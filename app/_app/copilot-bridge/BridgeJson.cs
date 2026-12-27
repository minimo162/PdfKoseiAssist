using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace CopilotBridge {
    // ConvertFrom-Json accepts single quotes and bare keys, and merges keys that differ only in case.
    // Structured output needs the RFC 8259 grammar and exact key names, so it is read here instead.
    public static class BridgeJson {
        public const int MaxDepth = 48;

        public static object Parse(string text) {
            var reader = new Reader(text);
            object value = reader.ReadValue(0);
            reader.SkipSpace();
            if (!reader.AtEnd) throw new FormatException("json");
            return value;
        }

        sealed class Reader {
            readonly string text;
            int pos;
            internal Reader(string text,int start = 0) { this.text = text ?? ""; pos = start; }
            internal int Position { get { return pos; } }
            internal bool AtEnd { get { return pos >= text.Length; } }

            // The page may draw spaces as no-break or zero-width characters. Between tokens they carry no meaning.
            static bool IsSpace(char c) {
                return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == 0xA0 || (c >= 0x200B && c <= 0x200D) || c == 0x2060 || c == 0xFEFF;
            }

            internal void SkipSpace() { while (pos < text.Length && IsSpace(text[pos])) pos++; }

            // Whether the bracket just before the reader starts JSON, as opposed to a placeholder or a link in prose.
            internal bool LooksLikeJson(bool array) {
                SkipSpace();
                return !AtEnd && (text[pos] == '"' || (array && (text[pos] == '{' || text[pos] == '[')));
            }

            static FormatException Bad() { return new FormatException("json"); }
            char Peek() { if (pos >= text.Length) throw Bad(); return text[pos]; }
            void Expect(char c) { if (Peek() != c) throw Bad(); pos++; }

            internal object ReadValue(int depth) {
                if (depth > MaxDepth) throw Bad();
                SkipSpace();
                char c = Peek();
                if (c == '{') return ReadObject(depth);
                if (c == '[') return ReadArray(depth);
                if (c == '"') return ReadString();
                if (c == '-' || (c >= '0' && c <= '9')) return ReadNumber();
                if (Word("true")) return true;
                if (Word("false")) return false;
                if (Word("null")) return null;
                throw Bad();
            }

            bool Word(string word) {
                if (string.CompareOrdinal(text,pos,word,0,word.Length) != 0) return false;
                pos += word.Length;
                return true;
            }

            object ReadObject(int depth) {
                var result = new Dictionary<string,object>(StringComparer.Ordinal);
                Expect('{');
                SkipSpace();
                if (Peek() == '}') { pos++; return result; }
                while (true) {
                    SkipSpace();
                    if (Peek() != '"') throw Bad();
                    string key = ReadString();
                    SkipSpace();
                    Expect(':');
                    // Two values for one name have no single meaning, so neither is chosen.
                    if (result.ContainsKey(key)) throw Bad();
                    result.Add(key,ReadValue(depth+1));
                    SkipSpace();
                    if (Peek() == ',') { pos++; continue; }
                    Expect('}');
                    return result;
                }
            }

            object ReadArray(int depth) {
                var result = new List<object>();
                Expect('[');
                SkipSpace();
                if (Peek() == ']') { pos++; return result.ToArray(); }
                while (true) {
                    result.Add(ReadValue(depth+1));
                    SkipSpace();
                    if (Peek() == ',') { pos++; continue; }
                    Expect(']');
                    return result.ToArray();
                }
            }

            string ReadString() {
                var result = new StringBuilder();
                Expect('"');
                while (true) {
                    char c = Peek();
                    pos++;
                    if (c == '"') return result.ToString();
                    if (c < ' ') throw Bad();
                    if (c != '\\') { result.Append(c); continue; }
                    char e = Peek();
                    pos++;
                    switch (e) {
                        case '"': case '\\': case '/': result.Append(e); break;
                        case 'b': result.Append('\b'); break;
                        case 'f': result.Append('\f'); break;
                        case 'n': result.Append('\n'); break;
                        case 'r': result.Append('\r'); break;
                        case 't': result.Append('\t'); break;
                        case 'u':
                            int code;
                            if (pos+4 > text.Length || !int.TryParse(text.Substring(pos,4),NumberStyles.AllowHexSpecifier,
                                CultureInfo.InvariantCulture,out code)) throw Bad();
                            result.Append((char)code);
                            pos += 4;
                            break;
                        default: throw Bad();
                    }
                }
            }

            void Digits() {
                int start = pos;
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
                if (pos == start) throw Bad();
            }

            object ReadNumber() {
                int start = pos;
                bool whole = true;
                if (Peek() == '-') pos++;
                if (Peek() == '0') pos++;
                else Digits();
                if (pos < text.Length && text[pos] == '.') { whole = false; pos++; Digits(); }
                if (pos < text.Length && (text[pos] == 'e' || text[pos] == 'E')) {
                    whole = false;
                    pos++;
                    if (pos < text.Length && (text[pos] == '+' || text[pos] == '-')) pos++;
                    Digits();
                }
                string raw = text.Substring(start,pos-start);
                var culture = CultureInfo.InvariantCulture;
                int small; long large; decimal exact; double wide;
                if (whole && raw != "-0") {
                    if (int.TryParse(raw,NumberStyles.AllowLeadingSign,culture,out small)) return small;
                    if (long.TryParse(raw,NumberStyles.AllowLeadingSign,culture,out large)) return large;
                }
                if (!double.TryParse(raw,NumberStyles.Float,culture,out wide) || double.IsInfinity(wide)) throw Bad();
                // decimal keeps the written digits but silently turns very small values into zero.
                if (decimal.TryParse(raw,NumberStyles.Float,culture,out exact) && (exact != 0 || wide == 0)) return exact;
                return wide;
            }
        }

        public static string Write(object value) {
            var result = new StringBuilder();
            WriteValue(result,value);
            return result.ToString();
        }

        static void WriteValue(StringBuilder to,object value) {
            if (value == null) { to.Append("null"); return; }
            var text = value as string;
            if (text != null) { WriteString(to,text); return; }
            if (value is bool) { to.Append((bool)value ? "true" : "false"); return; }
            var map = value as IDictionary<string,object>;
            if (map != null) {
                to.Append('{');
                bool first = true;
                foreach (var pair in map) {
                    if (!first) to.Append(',');
                    first = false;
                    WriteString(to,pair.Key);
                    to.Append(':');
                    WriteValue(to,pair.Value);
                }
                to.Append('}');
                return;
            }
            var list = value as object[];
            if (list != null) {
                to.Append('[');
                for (int i=0; i<list.Length; i++) {
                    if (i > 0) to.Append(',');
                    WriteValue(to,list[i]);
                }
                to.Append(']');
                return;
            }
            if (value is double) { to.Append(((double)value).ToString("R",CultureInfo.InvariantCulture)); return; }
            to.Append(Convert.ToString(value,CultureInfo.InvariantCulture));
        }

        static void WriteString(StringBuilder to,string text) {
            to.Append('"');
            foreach (char c in text) {
                switch (c) {
                    case '"': to.Append("\\\""); break;
                    case '\\': to.Append("\\\\"); break;
                    case '\b': to.Append("\\b"); break;
                    case '\f': to.Append("\\f"); break;
                    case '\n': to.Append("\\n"); break;
                    case '\r': to.Append("\\r"); break;
                    case '\t': to.Append("\\t"); break;
                    default:
                        if (c < ' ' || c == 0x2028 || c == 0x2029) to.Append("\\u").Append(((int)c).ToString("x4"));
                        else to.Append(c);
                        break;
                }
            }
            to.Append('"');
        }

        static readonly char[] Opening = {'{','['};

        // Every object and array written inside prose, outermost only. Null when one of them is broken or cut off,
        // so that a fragment of a damaged answer is never taken for the answer.
        public static object[] Find(string text) {
            text = text ?? "";
            var found = new List<object>();
            for (int start = text.IndexOfAny(Opening); start >= 0; ) {
                int next = start+1;
                var reader = new Reader(text,start);
                try {
                    object value = reader.ReadValue(0);
                    next = reader.Position;
                    // [1] in prose is a citation mark.
                    var list = value as object[];
                    if (list == null || list.Length != 1 || !(list[0] is int) || next-start > 5) found.Add(value);
                } catch (FormatException) {
                    if (new Reader(text,next).LooksLikeJson(text[start] == '[')) return null;
                }
                start = next < text.Length ? text.IndexOfAny(Opening,next) : -1;
            }
            return found.ToArray();
        }

        static readonly HashSet<string> Types = new HashSet<string>(StringComparer.Ordinal) {
            "object","array","string","number","integer","boolean","null" };

        // True only when every keyword is one that Validate enforces, or a pure annotation.
        public static bool IsSupportedSchema(object schema) { return Supported(schema,0); }

        static bool Supported(object node,int depth) {
            var map = node as Dictionary<string,object>;
            if (map == null || depth > MaxDepth) return false;
            foreach (var pair in map) {
                switch (pair.Key) {
                    case "type":
                        if (TypeNames(pair.Value) == null) return false;
                        break;
                    case "properties":
                        var properties = pair.Value as Dictionary<string,object>;
                        if (properties == null) return false;
                        foreach (var child in properties.Values) if (!Supported(child,depth+1)) return false;
                        break;
                    case "required":
                        var required = pair.Value as object[];
                        if (required == null) return false;
                        foreach (var name in required) if (!(name is string)) return false;
                        break;
                    case "items":
                        if (!Supported(pair.Value,depth+1)) return false;
                        break;
                    case "additionalProperties":
                        if (!(pair.Value is bool)) return false;
                        break;
                    case "enum":
                        var choices = pair.Value as object[];
                        if (choices == null || choices.Length == 0) return false;
                        break;
                    case "description": case "title":
                        if (!(pair.Value is string)) return false;
                        break;
                    case "strict":
                        if (pair.Value != null && !(pair.Value is bool)) return false;
                        break;
                    default: return false;
                }
            }
            return true;
        }

        static string[] TypeNames(object value) {
            var list = value is string ? new[]{value} : value as object[];
            if (list == null || list.Length == 0) return null;
            var names = new string[list.Length];
            for (int i=0; i<list.Length; i++) {
                names[i] = list[i] as string;
                if (names[i] == null || !Types.Contains(names[i])) return null;
            }
            return names;
        }

        static bool IsNumber(object value) { return value is int || value is long || value is decimal || value is double; }

        static bool HasType(object value,string type) {
            switch (type) {
                case "object": return value is Dictionary<string,object>;
                case "array": return value is object[];
                case "string": return value is string;
                case "boolean": return value is bool;
                case "null": return value == null;
                case "number": return IsNumber(value);
                default:
                    if (value is decimal) return decimal.Truncate((decimal)value) == (decimal)value;
                    if (value is double) return Math.Floor((double)value) == (double)value;
                    return IsNumber(value);
            }
        }

        static bool Same(object a,object b) {
            if (a == null || b == null) return a == null && b == null;
            if (IsNumber(a) && IsNumber(b)) {
                if (a is double || b is double) return Convert.ToDouble(a) == Convert.ToDouble(b);
                return Convert.ToDecimal(a) == Convert.ToDecimal(b);
            }
            var left = a as Dictionary<string,object>;
            var right = b as Dictionary<string,object>;
            if (left != null && right != null) {
                if (left.Count != right.Count) return false;
                foreach (var pair in left) {
                    object other;
                    if (!right.TryGetValue(pair.Key,out other) || !Same(pair.Value,other)) return false;
                }
                return true;
            }
            var first = a as object[];
            var second = b as object[];
            if (first != null && second != null) {
                if (first.Length != second.Length) return false;
                for (int i=0; i<first.Length; i++) if (!Same(first[i],second[i])) return false;
                return true;
            }
            return a.GetType() == b.GetType() && a.Equals(b);
        }

        // The schema must already have passed IsSupportedSchema.
        public static bool Validate(object value,object schema) {
            var rules = (Dictionary<string,object>)schema;
            object rule;
            if (rules.TryGetValue("type",out rule) && !Array.Exists(TypeNames(rule),delegate(string type) { return HasType(value,type); })) return false;
            if (rules.TryGetValue("enum",out rule) && !Array.Exists((object[])rule,delegate(object choice) { return Same(value,choice); })) return false;
            var map = value as Dictionary<string,object>;
            if (map != null) {
                if (rules.TryGetValue("required",out rule)) {
                    foreach (string name in (object[])rule) if (!map.ContainsKey(name)) return false;
                }
                var properties = rules.TryGetValue("properties",out rule) ? (Dictionary<string,object>)rule : null;
                bool closed = rules.TryGetValue("additionalProperties",out rule) && !(bool)rule;
                foreach (var pair in map) {
                    object child;
                    if (properties != null && properties.TryGetValue(pair.Key,out child)) {
                        if (!Validate(pair.Value,child)) return false;
                    } else if (closed) return false;
                }
            }
            var list = value as object[];
            if (list != null && rules.TryGetValue("items",out rule)) {
                foreach (var item in list) if (!Validate(item,rule)) return false;
            }
            return true;
        }
    }
}
