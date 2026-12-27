using System;
using System.Net;
using System.Net.Sockets;
using System.IO;
using System.Text;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Threading;

namespace CopilotBridge {
    public sealed class BridgeHttp : IDisposable {
        public const int MaxStreams = 16;
        const int KeepAliveMs = 15000;
        const int StalledWriteMs = 60000;
        const long MaxQueuedBytes = 16777216;
        const int MaxQueuedBlocks = 4096;
        readonly TcpListener listener;
        readonly string secret;
        readonly ConcurrentQueue<Request> pending = new ConcurrentQueue<Request>();
        readonly List<Request> streams = new List<Request>();
        readonly Timer pulse;
        int active;
        volatile bool stopped;
        public int Port { get { return ((IPEndPoint)listener.LocalEndpoint).Port; } }

        public BridgeHttp(int port, string token) {
            secret = token;
            listener = new TcpListener(IPAddress.Loopback, port);
            listener.ExclusiveAddressUse = true;
            listener.Start();
            pulse = new Timer(Pulse,null,1000,1000);
        }

        public int StreamCount { get { lock(streams) return streams.Count; } }
        public bool CanStartStream { get { return !stopped && StreamCount < MaxStreams; } }

        // Runs outside the server loop, so an idle or stalled reader never costs the loop any time.
        void Pulse(object state) {
            Request[] open;
            lock(streams) open = streams.ToArray();
            foreach (var r in open) r.Pulse(KeepAliveMs,StalledWriteMs);
        }

        bool Register(Request r) {
            lock(streams) {
                if (stopped || streams.Count >= MaxStreams) return false;
                streams.Add(r);
                return true;
            }
        }

        void Unregister(Request r) {
            lock(streams) {
                streams.Remove(r);
                Monitor.PulseAll(streams);
            }
        }

        public sealed class Request {
            internal readonly TcpClient Client;
            readonly BridgeHttp owner;
            public string Method, Path, Body;
            internal Dictionary<string,string> Headers;

            // Stream state. Every field below is guarded by gate.
            readonly object gate = new object();
            readonly Queue<byte[]> queue = new Queue<byte[]>();
            NetworkStream output;
            byte[] current;
            int offset, writeSize;
            long queuedBytes;
            bool started, writing, closing, finished, disconnected;
            DateTime lastQueued, writeStarted;

            internal Request(BridgeHttp owner,TcpClient client) { this.owner = owner; Client = client; }

            // Header values reach the application only after authorization has passed.
            public string Header(string name) {
                string value;
                return Headers != null && Headers.TryGetValue(name,out value) ? value : null;
            }

            public void Respond(int status, string json) { RespondWithHeaders(status,json,null); }

            public void RespondWithHeaders(int status, string json, IDictionary extra) {
                // A second status line would corrupt an open event stream.
                if (IsStreamStarted) { CloseStream(); return; }
                using (Client) {
                    try {
                        var stream = Client.GetStream();
                        byte[] body = Encoding.UTF8.GetBytes(json);
                        byte[] header = Encoding.ASCII.GetBytes("HTTP/1.1 " + status +
                            (status < 400 ? " OK" : " Error") +
                            "\r\nCache-Control: no-store\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n" +
                            FormatHeaders(extra) + "Content-Length: " + body.Length + "\r\n\r\n");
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

            static string FormatHeaders(IDictionary extra) {
                if (extra == null) return "";
                var text = new StringBuilder();
                foreach (DictionaryEntry pair in extra) {
                    string name = Convert.ToString(pair.Key), value = Convert.ToString(pair.Value);
                    if (value.Length == 0) continue;
                    foreach (char c in name) if (!(char.IsLetterOrDigit(c) && c < 128) && c != '-') throw new ArgumentException("header");
                    foreach (char c in value) if (c < 32 || c > 126) throw new ArgumentException("header");
                    text.Append(name).Append(": ").Append(value).Append("\r\n");
                }
                return text.ToString();
            }

            public bool IsStreamStarted { get { lock(gate) return started; } }
            public long QueuedBytes { get { lock(gate) return queuedBytes; } }

            public bool IsClientDisconnected {
                get {
                    lock(gate) {
                        if (disconnected || finished) return true;
                        try {
                            var socket = Client.Client;
                            if (socket == null) return true;
                            // The request is fully read, so readable with nothing available means the peer closed.
                            return socket.Poll(0,SelectMode.SelectRead) && socket.Available == 0;
                        } catch (SocketException) { return true; }
                        catch (ObjectDisposedException) { return true; }
                    }
                }
            }

            // False means nothing was written and the caller can still send an ordinary response.
            public bool StartSseStream(int statusCode, IDictionary extraHeaders) {
                byte[] header = Encoding.ASCII.GetBytes("HTTP/1.1 " + statusCode +
                    " OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: close\r\n" +
                    FormatHeaders(extraHeaders) + "\r\n");
                lock(gate) {
                    if (started || finished || !owner.Register(this)) return false;
                    started = true;
                    try { output = Client.GetStream(); }
                    catch (InvalidOperationException) { Finish(true); return true; }
                    Append(header);
                    Pump();
                    return true;
                }
            }

            // Only queues. The socket is written by the asynchronous flush chain.
            public bool TryEnqueueSse(string rawEventBlock) {
                byte[] block = Encoding.UTF8.GetBytes(rawEventBlock ?? "");
                lock(gate) {
                    if (!started || closing || finished) return false;
                    if (block.Length == 0) return true;
                    // One oversized block may pass alone; a backlog may not grow without limit.
                    if (queue.Count >= MaxQueuedBlocks || (queuedBytes > 0 && queuedBytes + block.Length > MaxQueuedBytes)) return false;
                    Append(block);
                    Pump();
                    return !finished;
                }
            }

            public void CloseStream() {
                lock(gate) {
                    if (!started || finished) return;
                    closing = true;
                    Pump();
                }
            }

            internal void Abort() { lock(gate) if (started && !finished) Finish(true); }

            internal void Pulse(int keepAliveMs,int stalledMs) {
                lock(gate) {
                    if (finished) return;
                    var now = DateTime.UtcNow;
                    if (writing && (now-writeStarted).TotalMilliseconds >= stalledMs) { Finish(true); return; }
                    if (closing || writing || queue.Count > 0 || (now-lastQueued).TotalMilliseconds < keepAliveMs) return;
                    Append(Encoding.ASCII.GetBytes(": keepalive\n\n"));
                    Pump();
                }
            }

            void Append(byte[] block) {
                queue.Enqueue(block);
                queuedBytes += block.Length;
                lastQueued = DateTime.UtcNow;
            }

            void Pump() {
                while (!writing && !finished) {
                    if (current == null) {
                        if (queue.Count == 0) {
                            if (closing) Finish(false);
                            return;
                        }
                        current = queue.Dequeue();
                        offset = 0;
                    }
                    writeSize = Math.Min(65536,current.Length-offset);
                    writing = true;
                    writeStarted = DateTime.UtcNow;
                    IAsyncResult result;
                    try { result = output.BeginWrite(current,offset,writeSize,Written,null); }
                    catch (Exception) { Finish(true); return; } // Any transport failure ends only this stream.
                    if (!result.CompletedSynchronously) return;
                    Complete(result);
                }
            }

            void Written(IAsyncResult result) {
                if (result.CompletedSynchronously) return; // Pump completes it without growing the stack.
                lock(gate) {
                    Complete(result);
                    Pump();
                }
            }

            void Complete(IAsyncResult result) {
                try { output.EndWrite(result); }
                catch (Exception) { Finish(true); return; }
                writing = false;
                if (finished) return;
                offset += writeSize;
                queuedBytes -= writeSize;
                if (offset >= current.Length) current = null;
            }

            void Finish(bool broken) {
                if (finished) return;
                finished = true;
                disconnected = disconnected || broken;
                writing = false;
                queue.Clear();
                queuedBytes = 0;
                try { if (!broken) Client.Client.Shutdown(SocketShutdown.Send); }
                catch (Exception) { disconnected = true; } // The peer left while the last block was in flight.
                finally {
                    Client.Close();
                    owner.Unregister(this);
                }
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
            r.Headers = headers;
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
                    var r = new Request(this,client);
                    try { Parse(r); }
                    catch (Exception) { r.Reject(400,"invalid_request"); }
                    finally { Interlocked.Decrement(ref active); }
                });
            }
            Request request;
            pending.TryDequeue(out request);
            return request;
        }

        // Streams get a short, bounded time to flush; a slow reader cannot hold the exit.
        void DrainStreams(int timeoutMs) {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            Request[] open;
            lock(streams) open = streams.ToArray();
            foreach (var r in open) r.CloseStream();
            lock(streams) {
                while (streams.Count > 0) {
                    int left = timeoutMs-(int)clock.ElapsedMilliseconds;
                    if (left <= 0 || !Monitor.Wait(streams,left)) break;
                }
                open = streams.ToArray();
            }
            foreach (var r in open) r.Abort();
        }

        public void Dispose() {
            lock(pending) {
                stopped = true;
                listener.Stop();
                Request r;
                while (pending.TryDequeue(out r)) r.Client.Close();
            }
            pulse.Dispose();
            DrainStreams(2000);
        }
    }
}
