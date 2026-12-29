using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

public sealed class Release {
    public const string AssetName = "MultiBridge-V2.exe";
    public const int MaxSize = 128 * 1024 * 1024;
    public const int MaxManifest = 4096;
    readonly byte[] body, signature;
    public byte[] Body { get { return (byte[])body.Clone(); } }
    public byte[] Signature { get { return (byte[])signature.Clone(); } }
    public Version Version { get; private set; }
    public string Tag { get { return "v" + Version; } }
    public int Size { get; private set; }
    public string Sha256 { get; private set; }

    Release(byte[] body, byte[] signature, Version version, int size, string digest) {
        this.body = body;
        this.signature = signature;
        Version = version;
        Size = size;
        Sha256 = digest;
    }

    internal static Version Newer(string tag, Version installed) {
        Version version;
        if (tag == null || installed == null || !Regex.IsMatch(tag, @"\Av[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z") ||
            !Version.TryParse(tag.Substring(1), out version) || "v" + version != tag || version <= installed ||
            version.Major > 65534 || version.Minor > 65534 || version.Build > 65534)
            throw new InvalidDataException("Invalid or outdated release tag.");
        return version;
    }

    public static Release Verify(byte[] body, byte[] signature, string tag, Version installed, RSA key) {
        if (key == null || body == null || body.Length == 0 || body.Length > MaxManifest || signature == null ||
            signature.Length != key.KeySize / 8) throw new InvalidDataException("Invalid manifest length.");
        var bytes = (byte[])body.Clone();
        var proof = (byte[])signature.Clone();
        if (!key.VerifyData(bytes, proof, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
            throw new InvalidDataException("Invalid release signature.");

        Version version = Newer(tag, installed);
        var manifest = ReleaseJson.Parse(bytes);
        string digest = manifest.Text("sha256");
        int size = manifest.Get("size") is int ? (int)manifest["size"] : 0;
        if (manifest.Count != 5 || manifest.Text("version") != version.ToString() ||
            manifest.Text("platform") != "win-x64" || manifest.Text("name") != AssetName ||
            size <= 0 || size > MaxSize || !Regex.IsMatch(digest, @"\A[0-9a-fA-F]{64}\z"))
            throw new InvalidDataException("Invalid Windows release manifest.");
        return new Release(bytes, proof, version, size, digest.ToLowerInvariant());
    }

    public void VerifyAsset(Stream file) {
        if (file.Length != Size) throw new InvalidDataException("Invalid release size.");
        file.Position = 0;
        using (var hash = SHA256.Create()) {
            var digest = BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
            if (digest != Sha256) throw new InvalidDataException("Invalid release digest.");
        }
    }
}

// Framework's JavaScriptSerializer accepts duplicate members and coerces types.
// Read bounded release JSON strictly, preserving only integer numbers needed here.
sealed class ReleaseJson : Dictionary<string, object> {
    public object Get(string name) {
        object value;
        if (!TryGetValue(name, out value)) throw new InvalidDataException("Missing release field.");
        return value;
    }

    public string Text(string name) {
        var text = Get(name) as string;
        if (text == null) throw new InvalidDataException("Expected a release string.");
        return text;
    }

    public static ReleaseJson Parse(byte[] data) {
        try {
            var reader = new Reader(new UTF8Encoding(false, true).GetString(data));
            var result = reader.Value(0) as ReleaseJson;
            if (result == null || !reader.End) throw new InvalidDataException();
            return result;
        } catch (DecoderFallbackException) { throw new InvalidDataException("Invalid UTF-8."); }
    }

    sealed class Reader {
        static readonly Regex Literal = new Regex(@"\G(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[Ee][+-]?[0-9]+)?)");
        readonly string text;
        int offset;
        public Reader(string text) { this.text = text; }
        public bool End { get { Space(); return offset == text.Length; } }

        void Space() {
            while (offset < text.Length && " \r\n\t".IndexOf(text[offset]) >= 0) offset++;
        }

        bool Take(char c) {
            Space();
            if (offset >= text.Length || text[offset] != c) return false;
            offset++;
            return true;
        }

        public object Value(int depth) {
            if (depth > 24 || End) throw new InvalidDataException();
            if (Take('{')) {
                var fields = new ReleaseJson();
                if (Take('}')) return fields;
                do {
                    string name = Quoted();
                    if (fields.ContainsKey(name) || !Take(':')) throw new InvalidDataException();
                    fields.Add(name, Value(depth + 1));
                } while (Take(','));
                if (!Take('}')) throw new InvalidDataException();
                return fields;
            }
            if (Take('[')) {
                var items = new List<object>();
                if (Take(']')) return items;
                do { items.Add(Value(depth + 1)); } while (Take(','));
                if (!Take(']')) throw new InvalidDataException();
                return items;
            }
            if (text[offset] == '"') return Quoted();
            var match = Literal.Match(text, offset);
            if (!match.Success) throw new InvalidDataException();
            offset += match.Length;
            if (match.Value == "false") return false;
            if (match.Value == "true") return true;
            int number;
            if (int.TryParse(match.Value, NumberStyles.None, CultureInfo.InvariantCulture, out number)) return number;
            return null;
        }

        string Quoted() {
            if (!Take('"')) throw new InvalidDataException();
            var result = new StringBuilder();
            while (offset < text.Length) {
                char c = text[offset++];
                if (c == '"') return result.ToString();
                if (c < ' ') throw new InvalidDataException();
                if (c == '\\') {
                    if (offset == text.Length) throw new InvalidDataException();
                    char escape = text[offset++];
                    int index = "\"\\/bfnrt".IndexOf(escape);
                    if (index >= 0) c = "\"\\/\b\f\n\r\t"[index];
                    else {
                        ushort code;
                        if (escape != 'u' || offset + 4 > text.Length || !ushort.TryParse(text.Substring(offset, 4),
                            NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out code)) throw new InvalidDataException();
                        offset += 4;
                        c = (char)code;
                    }
                }
                result.Append(c);
            }
            throw new InvalidDataException();
        }
    }
}
