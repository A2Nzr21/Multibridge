using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

// Build-time only. Keep the full-resolution master untouched.
public static class Brand {
    static Rectangle Artwork(Bitmap image) {
        int left = image.Width, top = image.Height, right = -1, bottom = -1;
        for (int y = 0; y < image.Height; y++) {
            for (int x = 0; x < image.Width; x++) {
                if (image.GetPixel(x, y).A == 0) continue;
                left = Math.Min(left, x); top = Math.Min(top, y);
                right = Math.Max(right, x); bottom = Math.Max(bottom, y);
            }
        }
        if (right < left) throw new InvalidDataException("Empty logo.png");
        return Rectangle.FromLTRB(left, top, right + 1, bottom + 1);
    }

    static byte[] Png(Bitmap image, Rectangle crop, int size) {
        using (var canvas = new Bitmap(size, size))
        using (var g = Graphics.FromImage(canvas))
        using (var stream = new MemoryStream()) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            float scale = (float)size / Math.Max(crop.Width, crop.Height);
            float w = crop.Width * scale, h = crop.Height * scale;
            var target = new RectangleF((size-w)/2, (size-h)/2, w, h);
            g.DrawImage(image, target, crop, GraphicsUnit.Pixel);
            canvas.Save(stream, ImageFormat.Png);
            return stream.ToArray();
        }
    }

    public static void Render(string source, string mark, string icon) {
        using (var image = new Bitmap(source))
        using (var output = new BinaryWriter(File.Create(icon))) {
            var crop = Artwork(image);
            File.WriteAllBytes(mark, Png(image, crop, 192));
            int[] sizes = { 16, 24, 32, 48, 64, 128, 256 };
            var frames = new byte[sizes.Length][];
            output.Write((short)0); output.Write((short)1); output.Write((short)sizes.Length);
            int offset = 6 + sizes.Length * 16;
            for (int i = 0; i < sizes.Length; i++) {
                int size = sizes[i];
                frames[i] = Png(image, crop, size);
                // ICO width and height use zero for 256 pixels.
                output.Write((byte)size); output.Write((byte)size); output.Write((short)0);
                output.Write((short)1); output.Write((short)32);
                output.Write(frames[i].Length); output.Write(offset);
                offset += frames[i].Length;
            }
            foreach (var frame in frames) output.Write(frame);
        }
    }
}
