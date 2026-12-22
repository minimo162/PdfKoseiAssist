using System;
using System.Net;
using System.Net.Sockets;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Threading;

namespace CopilotBridge {
    public sealed class BridgeHttp : IDisposable {
        readonly TcpListener listener;
        readonly string secret;
        readonly ConcurrentQueue<Request> pending = new ConcurrentQueue<Request>();
        int active;
        volatile bool stopped;
        public int Port { get { return ((IPEndPoint)listener.LocalEndpoint).Port; } }

        public BridgeHttp(int port, string token) {
            secret = token;
            listener = new TcpListener(IPAddress.Loopback, port);
            listener.ExclusiveAddressUse = true;
            listener.Start();
        }

        public sealed class Request {
            internal readonly TcpClient Client;
            public string Method, Path, Body;
            internal Request(TcpClient client) { Client = client; }

            public void Respond(int status, string json) {
                using (Client) {
                    try {
                        var stream = Client.GetStream();
                        byte[] body = Encoding.UTF8.GetBytes(json);
                        byte[] header = Encoding.ASCII.GetBytes("HTTP/1.1 " + status +
                            (status < 400 ? " OK" : " Error") +
                            "\r\nCache-Control: no-store\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\nContent-Length: " +
                            body.Length + "\r\n\r\n");
                        stream.Write(header, 0, header.Length);
                        stream.Write(body, 0, body.Length);
                        Client.Client.Shutdown(SocketShutdown.Send);
                    } catch (IOException) { return; } // Peer closed before the response.
                    catch (SocketException) { return; }
                    catch (InvalidOperationException) { return; }
                }
            }

            public void Reject(int status, string code) {
                const string message = "Request rejected.";
                Respond(status, "{\"ok\":false,\"error\":{\"code\":\"" + code + "\",\"message\":\"" + message + "\"}}");
            }
        }

        bool Matches(string value) {
            int diff = value.Length ^ secret.Length;
            for (int i=0; i < Math.Max(value.Length,secret.Length); i++)
                diff |= (i < value.Length ? value[i] : 0) ^ (i < secret.Length ? secret[i] : 0);
            return diff == 0;
        }

        static void DiscardBody(NetworkStream stream,long length) {
            var discard = new byte[4096];
            stream.ReadTimeout = 500;
            try {
                while (length > 0) {
                    int n = stream.Read(discard,0,(int)Math.Min(length,discard.Length));
                    if (n == 0) return;
                    length -= n;
                }
            } catch (IOException) { return; } // Still send the authorization result.
        }

        void Parse(Request r) {
            var stream = r.Client.GetStream();
            var buffer = new byte[16384];
            int count = 0;
            do {
                if (count == buffer.Length) { r.Reject(431,"header_limit"); return; }
                int c = stream.ReadByte();
                if (c < 0 || c > 127 || c == 0) throw new InvalidDataException();
                buffer[count++] = (byte)c;
            } while (count < 4 || buffer[count-4]!=13 || buffer[count-3]!=10 || buffer[count-2]!=13 || buffer[count-1]!=10);
            string[] lines = Encoding.ASCII.GetString(buffer,0,count-4).Split(new[]{"\r\n"},StringSplitOptions.None);
            var first = lines[0].Split(' ');
            if (first.Length!=3 || first[2]!="HTTP/1.1") throw new InvalidDataException();
            r.Method = first[0];
            r.Path = first[1];
            var headers = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
            for (int i=1; i<lines.Length; i++) {
                int colon = lines[i].IndexOf(':');
                if (colon<1) throw new InvalidDataException();
                string key = lines[i].Substring(0,colon);
                if (key.Trim()!=key || headers.ContainsKey(key)) throw new InvalidDataException();
                headers.Add(key,lines[i].Substring(colon+1).Trim());
            }
            string value;
            long length = 0;
            if (headers.ContainsKey("Transfer-Encoding") ||
                (headers.TryGetValue("Content-Length",out value) &&
                !long.TryParse(value,System.Globalization.NumberStyles.None,System.Globalization.CultureInfo.InvariantCulture,out length)))
                throw new InvalidDataException();
            int denied = 0;
            if (!headers.TryGetValue("Host",out value) || value!="127.0.0.1:"+Port ||
                headers.ContainsKey("Origin") || (headers.TryGetValue("Sec-Fetch-Site",out value) && value!="none")) {
                denied = 403;
            }
            else if (!headers.TryGetValue("Authorization",out value) || !value.StartsWith("Bearer ",StringComparison.OrdinalIgnoreCase) ||
                value.Length<=7 || value.IndexOfAny(new[]{' ','\t'},7)>=0) {
                denied = 401;
            } else if (!Matches(value.Substring(7))) denied = 403;
            if (denied != 0) {
                // Windows may reset a connection closed with unread POST data, including
                // bytes still in transit. Discard only the declared body, never parse it.
                if (length > 0 && length <= 8388608 && !headers.ContainsKey("Expect")) {
                    DiscardBody(stream,length);
                }
                r.Reject(denied,denied == 401 ? "unauthorized" : "forbidden");
                return;
            }
            if (length > 8388608) { r.Reject(413,"body_limit"); return; }
            if (headers.TryGetValue("Expect",out value) && value.Equals("100-continue",StringComparison.OrdinalIgnoreCase)) {
                var interim = Encoding.ASCII.GetBytes("HTTP/1.1 100 Continue\r\n\r\n");
                stream.Write(interim,0,interim.Length);
            }
            var body = new byte[(int)length];
            for (int pos=0; pos < body.Length;) {
                int n = stream.Read(body,pos,body.Length-pos);
                if (n==0) throw new EndOfStreamException();
                pos += n;
            }
            r.Body = new UTF8Encoding(false,true).GetString(body);
            lock(pending) {
                if (stopped) r.Client.Close();
                else pending.Enqueue(r);
            }
        }

        public Request Poll() {
            if (listener.Pending() && active < 12 && pending.Count < 16) {
                var client = listener.AcceptTcpClient();
                client.ReceiveTimeout = client.SendTimeout = 5000;
                Interlocked.Increment(ref active);
                ThreadPool.QueueUserWorkItem(delegate {
                    var r = new Request(client);
                    try { Parse(r); }
                    catch (Exception) { r.Reject(400,"invalid_request"); }
                    finally { Interlocked.Decrement(ref active); }
                });
            }
            Request request;
            pending.TryDequeue(out request);
            return request;
        }

        public void Dispose() {
            lock(pending) {
                stopped = true;
                listener.Stop();
                Request r;
                while (pending.TryDequeue(out r)) r.Client.Close();
            }
        }
    }
}
