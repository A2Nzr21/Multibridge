using System;
using System.Security.Cryptography;

public static class UpdateKey {
    public static RSA Open() {
        var key = new RSACng();
        try {
            key.ImportParameters(new RSAParameters {
                Modulus = Convert.FromBase64String("0wNl/moYMjsYN2RJKAdFcdA9MHYo0JvK34vAEFvXQl4aPuZkhloVWrKviIQd5qLojbO225hhE1I3b4nZIThtHUX3uZjpnexzrVvxdlobG96Jel0BNkRdmxMOp43gDeADFCSaPJanjhxK5uiX42Cu9SkyHo5fhsgP3MccodN8zA9CfN9xpG/Ka8CXPR+yg7UYqUuqPiKFkHrKE8lFuzAVX50qgMaZznyUNLj6JY72F9laKrtaoY5an8Kg2iVwHw6kUvEQBxzLJY1m6KJBquemKpmjoEi7xNvvVCOv4V3HtKJe/+q8sg9VB+ljbyBopJRYuUd0kLtMfqHTqETfIxH3s5EtbOxv6nulW/6ArDHzW9hDSsLfDPSTTt7waOG8oL+1JyPRzTslyE+O8C5EK63xqhbte7ziUhPpfO856OgUQlXjK+BEYI4jkeYrNjvnxhrdHpvtbgJBIFKSwNfWkNISaz07hFrmr6nPveEg2D6yHt9Cc7WzjkOiJP8/CAK9zlyd"),
                Exponent = Convert.FromBase64String("AQAB")
            });
            return key;
        } catch { key.Dispose(); throw; }
    }
}
