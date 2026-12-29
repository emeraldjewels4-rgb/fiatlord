using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security;
using System.Text;

namespace Fusion.Bytecode;

// FUS2 bytecode runner.  The wire format is documented in fusion/bytecode.py.
// Legacy FUS1 files are still accepted: they have no line table and their
// jump/call operands are absolute file offsets rather than code offsets.
public static class Runner
{
    private const int MaxStack = 4096;
    private const int MaxFrames = 256;
    private const int MaxSlots = 65536;
    private const int MaxSteps = 16_000_000;

    private sealed class Frame
    {
        public int Pc;
        public List<object> Slots = new();
    }

    public static int MainFor(string[] args)
    {
        if (args.Length != 1)
        {
            Console.Error.WriteLine("usage: fusion-bytecode <file>");
            return 2;
        }

        try
        {
            Run(File.ReadAllBytes(args[0]), Console.In, Console.Out);
            return 0;
        }
        catch (Exception error) when (error is IOException or InvalidDataException or
            ArgumentException or NotSupportedException or UnauthorizedAccessException or
            SecurityException or OverflowException)
        {
            var message = error switch
            {
                OverflowException => "signed int32 overflow",
                EndOfStreamException => "truncated bytecode",
                _ => error.Message,
            };
            Console.Error.WriteLine($"fusion-bytecode: {message}");
            return 1;
        }
    }

    private static void ValidateCode(byte[] data, int codeStart, int codeLength)
    {
        int position = 0;
        void Require(int count)
        {
            if (position + count > codeLength)
                throw new InvalidDataException("truncated bytecode");
        }
        while (position < codeLength)
        {
            int start = position;
            int opcode = data[codeStart + position++];
            switch (opcode)
            {
                case 1: // PUSH_I32
                case 8: // JMP
                case 9: // JZ
                case 10: // JNZ
                    Require(4);
                    position += 4;
                    break;
                case 20: // CALL
                    Require(5);
                    position += 5;
                    break;
                case 22: // CALL_INDIRECT
                    Require(1);
                    position += 1;
                    break;
                case 6: // LOAD_U16
                case 7: // STORE_U16
                case 33: // NEW_ARRAY
                case 34: // NEW_OBJECT
                case 38: // LOAD_GLOBAL
                case 39: // STORE_GLOBAL
                    Require(2);
                    position += 2;
                    break;
                case 23: // PUSH_STR
                {
                    Require(2);
                    int length = data[codeStart + position] | (data[codeStart + position + 1] << 8);
                    position += 2;
                    if (position + length > codeLength)
                        throw new InvalidDataException("truncated string literal");
                    try
                    {
                        new UTF8Encoding(false, true).GetString(data, codeStart + position, length);
                    }
                    catch (DecoderFallbackException)
                    {
                        throw new InvalidDataException("string literal is not valid UTF-8");
                    }
                    position += length;
                    break;
                }
                case 0: // HALT
                case 2: // ADD
                case 3: // SUB
                case 4: // MUL
                case 5: // PRINT
                case 11: // EQ
                case 12: // NE
                case 13: // LT
                case 14: // LE
                case 15: // GT
                case 16: // GE
                case 17: // NOT
                case 18: // DUP
                case 19: // POP
                case 21: // RET
                case 24: // CONCAT
                case 25: // ABS
                case 26: // MIN
                case 27: // MAX
                case 28: // STR_LEN
                case 29: // STR_AT
                case 30: // STR_SLICE
                case 31: // INT_TO_STR
                case 32: // STR_TO_INT
                case 35: // INDEX_GET
                case 36: // INDEX_SET
                case 37: // LEN
                case 40: // INPUT
                case 41: // PUSH_NULL
                    break;
                default:
                    throw new InvalidDataException($"unknown opcode {opcode} at code offset {start}");
            }
        }
    }

    public static void Run(byte[] data, TextReader input, TextWriter output)
    {
        if (data.Length < 4)
            throw new InvalidDataException("truncated bytecode");

        bool legacy = data[0] == 'F' && data[1] == 'U' && data[2] == 'S' && data[3] == '1';
        bool modern = data[0] == 'F' && data[1] == 'U' && data[2] == 'S' && data[3] == '2';
        if (!legacy && !modern)
            throw new InvalidDataException("invalid FUS2 header");

        int codeStart = 4;
        int jumpBase = 4;
        var lineOffsets = new List<uint>();
        var lineValues = new List<uint>();

        if (modern)
        {
            if (data.Length < 9)
                throw new InvalidDataException("truncated bytecode");
            if (data[4] != 1)
                throw new InvalidDataException("unsupported FUS2 version");
            uint count = ReadU32(data, 5);
            long start = 9L + (long)count * 8;
            if (start > data.Length)
                throw new InvalidDataException("truncated line table");
            codeStart = (int)start;
            for (uint index = 0; index < count; index++)
            {
                lineOffsets.Add(ReadU32(data, 9 + (int)index * 8));
                lineValues.Add(ReadU32(data, 13 + (int)index * 8));
            }
            jumpBase = 0;
        }

        int codeLength = data.Length - codeStart;
        ValidateCode(data, codeStart, codeLength);
        int position = 0;
        int current = 0;
        int steps = 0;
        var stack = new List<object>();
        var frames = new List<Frame> { new() };

        int LineFor(int offset)
        {
            int found = -1;
            for (int index = 0; index < lineOffsets.Count; index++)
            {
                if (lineOffsets[index] > offset)
                    break;
                found = (int)lineValues[index];
            }
            return found;
        }

        void Fail(string message)
        {
            int line = LineFor(current);
            throw new InvalidDataException(line < 0 ? message : $"line {line}: {message}");
        }

        object Pop()
        {
            if (stack.Count == 0)
                Fail("stack underflow");
            var value = stack[^1];
            stack.RemoveAt(stack.Count - 1);
            return value;
        }

        void Push(object value)
        {
            if (stack.Count >= MaxStack)
                Fail("stack overflow");
            stack.Add(value);
        }

        static bool IsInt(object value) => value is int;
        static bool IsString(object value) => value is string;

        static bool Truthy(object value)
        {
            if (value is int number) return number != 0;
            if (value is string text) return text.Length > 0;
            if (value is List<object> list) return list.Count > 0;
            if (value is List<KeyValuePair<string, object>> dict) return dict.Count > 0;
            return false;
        }
        static string Text(object value)
        {
            if (value is null) return "null";
            if (value is int number) return number.ToString(CultureInfo.InvariantCulture);
            if (value is string text) return text;
            if (value is List<object> list)
            {
                var parts = new List<string>();
                foreach (var item in list) parts.Add(Text(item));
                return "[" + string.Join(", ", parts) + "]";
            }
            if (value is List<KeyValuePair<string, object>> dict)
            {
                var parts = new List<string>();
                foreach (var kv in dict) parts.Add("\"" + kv.Key + "\": " + Text(kv.Value));
                return "{" + string.Join(", ", parts) + "}";
            }
            return value.ToString() ?? "";
        }
        static string TypeName(object value)
        {
            if (value is null) return "null";
            if (value is int) return "int";
            if (value is string) return "string";
            if (value is List<object>) return "array";
            if (value is List<KeyValuePair<string, object>>) return "object";
            return "unknown";
        }
        static List<Rune> StringRunes(string value)
        {
            var runes = new List<Rune>();
            foreach (var rune in value.EnumerateRunes()) runes.Add(rune);
            return runes;
        }

        static int CompareText(string a, string b)
        {
            var left = StringRunes(a);
            var right = StringRunes(b);
            int length = Math.Min(left.Count, right.Count);
            for (int i = 0; i < length; i++)
            {
                if (left[i].Value != right[i].Value)
                    return left[i].Value < right[i].Value ? -1 : 1;
            }
            return left.Count.CompareTo(right.Count);
        }

        static string NormalizeDigits(string value)
        {
            var builder = new StringBuilder();
            foreach (var ch in value)
            {
                if (ch == '\u2070') builder.Append('0');
                else if (ch == '\u00B9') builder.Append('1');
                else if (ch == '\u00B2') builder.Append('2');
                else if (ch == '\u00B3') builder.Append('3');
                else if (ch >= '\u2074' && ch <= '\u2079') builder.Append((char)('4' + (ch - '\u2074')));
                else if (ch >= '\u2080' && ch <= '\u2089') builder.Append((char)('0' + (ch - '\u2080')));
                else builder.Append(ch);
            }
            return builder.ToString();
        }

        static bool TryParseInteger(string raw, out int result)
        {
            result = 0;
            string s = NormalizeDigits(raw).Trim();
            if (s.Length == 0) return false;
            int pos = 0;
            bool neg = false;
            if (s[0] == '+' || s[0] == '-')
            {
                neg = s[0] == '-';
                pos = 1;
            }
            if (pos >= s.Length) return false;
            long value = 0;
            for (; pos < s.Length; pos++)
            {
                char ch = s[pos];
                if (ch < '0' || ch > '9') return false;
                value = value * 10 + (ch - '0');
                if (value > 2147483648L) return false;
            }
            if (neg) value = -value;
            if (value < int.MinValue || value > int.MaxValue) return false;
            result = (int)value;
            return true;
        }

        static bool DeepEqual(object a, object b)
        {
            if (a is null && b is null) return true;
            if (a is int ai && b is int bi) return ai == bi;
            if (a is string as_ && b is string bs) return as_ == bs;
            if (a is List<object> la && b is List<object> lb)
            {
                if (la.Count != lb.Count) return false;
                for (int i = 0; i < la.Count; i++)
                    if (!DeepEqual(la[i], lb[i])) return false;
                return true;
            }
            if (a is List<KeyValuePair<string, object>> da && b is List<KeyValuePair<string, object>> db)
            {
                if (da.Count != db.Count) return false;
                for (int i = 0; i < da.Count; i++)
                {
                    bool found = false;
                    foreach (var kv in db)
                    {
                        if (kv.Key == da[i].Key)
                        {
                            if (!DeepEqual(da[i].Value, kv.Value)) return false;
                            found = true;
                            break;
                        }
                    }
                    if (!found) return false;
                }
                return true;
            }
            return false;
        }

        int ReadU16()
        {
            if (position + 2 > codeLength)
                Fail("truncated bytecode");
            int value = data[codeStart + position] | (data[codeStart + position + 1] << 8);
            position += 2;
            return value;
        }

        int ReadI32()
        {
            if (position + 4 > codeLength)
                Fail("truncated bytecode");
            int value = data[codeStart + position]
                | (data[codeStart + position + 1] << 8)
                | (data[codeStart + position + 2] << 16)
                | (data[codeStart + position + 3] << 24);
            position += 4;
            return value;
        }

        int Checked(long value)
        {
            if (value < int.MinValue || value > int.MaxValue)
                Fail("signed int32 overflow");
            return (int)value;
        }

        List<object> Slots() => frames[^1].Slots;

        void Call(int target, int argc)
        {
            if (target < 0 || target >= codeLength)
                Fail("call target is outside the bytecode");
            if (frames.Count >= MaxFrames)
                Fail("call stack overflow");
            var args = new List<object>(argc);
            for (int index = 0; index < argc; index++)
                args.Add(Pop());
            args.Reverse();
            frames[^1].Pc = position;
            frames.Add(new Frame { Pc = target, Slots = args });
            position = target;
        }

        while (true)
        {
            if (++steps > MaxSteps)
                Fail("instruction limit exceeded");
            if (position >= codeLength)
                Fail("missing HALT");
            current = position;
            int opcode = data[codeStart + position++];

            switch (opcode)
            {
                case 0: // HALT
                    if (frames.Count != 1)
                        Fail("HALT inside a function");
                    // FUS2 appends function chunks after the main chunk, so bytes
                    // after HALT are expected there.  Legacy FUS1 has no functions.
                    if (legacy && position != codeLength)
                        Fail("trailing bytes after HALT");
                    if (stack.Count != 0)
                        Fail("nonempty stack at HALT");
                    return;
                case 1: // PUSH_I32
                    Push(ReadI32());
                    break;
                case 41: // PUSH_NULL
                    Push(null);
                    break;
                case 2: // ADD
                {
                    object right = Pop();
                    object left = Pop();
                    if (IsInt(left) && IsInt(right))
                        Push(Checked((long)(int)left + (int)right));
                    else if (left is string leftText && right is string rightText)
                        Push(leftText + rightText);
                    else
                        Fail($"cannot add {TypeName(left)} and {TypeName(right)}");
                    break;
                }
                case 3: // SUB
                {
                    object right = Pop();
                    object left = Pop();
                    if (!IsInt(left) || !IsInt(right))
                        Fail("'-' needs two integers");
                    Push(Checked((long)(int)left - (int)right));
                    break;
                }
                case 4: // MUL
                {
                    object right = Pop();
                    object left = Pop();
                    if (!IsInt(left) || !IsInt(right))
                        Fail("'*' needs two integers");
                    Push(Checked((long)(int)left * (int)right));
                    break;
                }
                case 5: // PRINT
                    output.WriteLine(Text(Pop()));
                    break;
                case 6: // LOAD_U16
                {
                    int slot = ReadU16();
                    var currentSlots = Slots();
                    if (slot >= currentSlots.Count)
                        Fail("slot does not exist");
                    Push(currentSlots[slot]);
                    break;
                }
                case 7: // STORE_U16
                {
                    // Append the next slot, or update a re-declared loop body slot.
                    int slot = ReadU16();
                    var currentSlots = Slots();
                    if (slot > currentSlots.Count)
                        Fail("slots must be contiguous");
                    object value = Pop();
                    if (slot == currentSlots.Count)
                    {
                        if (currentSlots.Count >= MaxSlots)
                            Fail("too many slots");
                        currentSlots.Add(value);
                    }
                    else
                    {
                        currentSlots[slot] = value;
                    }
                    break;
                }
                case 8: // JMP
                case 9: // JZ
                case 10: // JNZ
                {
                    int target = ReadI32() - jumpBase;
                    if (target < 0 || target >= codeLength)
                        Fail("jump target is outside the bytecode");
                    bool take = opcode == 8 ||
                        (opcode == 9 && !Truthy(Pop())) ||
                        (opcode == 10 && Truthy(Pop()));
                    if (take)
                        position = target;
                    break;
                }
                case 11: // EQ
                case 12: // NE
                case 13: // LT
                case 14: // LE
                case 15: // GT
                case 16: // GE
                {
                    object right = Pop();
                    object left = Pop();
                    bool result;
                    if (opcode == 11)
                        result = DeepEqual(left, right);
                    else if (opcode == 12)
                        result = !DeepEqual(left, right);
                    else if (IsInt(left) && IsInt(right))
                    {
                        int a = (int)left;
                        int b = (int)right;
                        result = opcode switch
                        {
                            13 => a < b,
                            14 => a <= b,
                            15 => a > b,
                            _ => a >= b,
                        };
                    }
                    else if (left is string a && right is string b)
                    {
                        int order = CompareText(a, b);
                        result = opcode switch
                        {
                            13 => order < 0,
                            14 => order <= 0,
                            15 => order > 0,
                            _ => order >= 0,
                        };
                    }
                    else
                    {
                        Fail($"cannot compare {TypeName(left)} and {TypeName(right)}");
                    }
                    Push(result ? 1 : 0);
                    break;
                }
                case 17: // NOT
                    Push(Truthy(Pop()) ? 0 : 1);
                    break;
                case 18: // DUP
                    if (stack.Count == 0)
                        Fail("stack underflow");
                    Push(stack[^1]);
                    break;
                case 19: // POP
                    Pop();
                    break;
                case 20: // CALL
                {
                    int target = ReadI32() - jumpBase;
                    if (position >= codeLength)
                        Fail("truncated bytecode");
                    int argc = data[codeStart + position++];
                    Call(target, argc);
                    break;
                }
                case 21: // RET
                {
                    object value = Pop();
                    if (frames.Count == 1)
                        Fail("RET outside a function");
                    frames.RemoveAt(frames.Count - 1);
                    position = frames[^1].Pc;
                    Push(value);
                    break;
                }
                case 22: // CALL_INDIRECT
                {
                    if (position >= codeLength)
                        Fail("truncated bytecode");
                    int argc = data[codeStart + position++];
                    object target = Pop();
                    if (!IsInt(target) || (int)target >= 0)
                        Fail("call target must be a function reference");
                    Call((int)(-(long)(int)target - 1), argc);
                    break;
                }
                case 23: // PUSH_STR
                {
                    int length = ReadU16();
                    if (position + length > codeLength)
                        Fail("truncated string literal");
                    try
                    {
                        Push(new UTF8Encoding(false, true).GetString(data, codeStart + position, length));
                    }
                    catch (DecoderFallbackException)
                    {
                        Fail("string literal is not valid UTF-8");
                    }
                    position += length;
                    break;
                }
                case 24: // CONCAT
                {
                    object right = Pop();
                    object left = Pop();
                    Push(Text(left) + Text(right));
                    break;
                }
                case 25: // ABS
                {
                    object value = Pop();
                    if (!IsInt(value))
                        Fail("abs needs an integer");
                    int number = (int)value;
                    if (number == int.MinValue)
                        Fail("signed int32 overflow");
                    Push(number < 0 ? -number : number);
                    break;
                }
                case 26: // MIN
                case 27: // MAX
                {
                    object right = Pop();
                    object left = Pop();
                    if (!IsInt(left) || !IsInt(right))
                        Fail(opcode == 26 ? "min needs two integers" : "max needs two integers");
                    int a = (int)left;
                    int b = (int)right;
                    Push(opcode == 26 ? (a <= b ? a : b) : (a >= b ? a : b));
                    break;
                }
                case 28: // STR_LEN
                {
                    object value = Pop();
                    if (!IsString(value)) Fail("len needs a string");
                    Push(StringRunes((string)value).Count);
                    break;
                }
                case 29: // STR_AT
                {
                    object index = Pop();
                    object value = Pop();
                    if (!IsInt(index) || !IsString(value)) Fail("index needs an integer and a string");
                    var runes = StringRunes((string)value);
                    int i = (int)index;
                    if (i < 0 || i >= runes.Count) Fail("index out of range");
                    Push(runes[i].ToString());
                    break;
                }
                case 30: // STR_SLICE
                {
                    object end = Pop();
                    object start = Pop();
                    object value = Pop();
                    if (!IsInt(start) || !IsInt(end) || !IsString(value)) Fail("slice needs two integers and a string");
                    var runes = StringRunes((string)value);
                    int a = (int)start;
                    int b = (int)end;
                    if (a < 0 || b > runes.Count || a > b) Fail("slice out of range");
                    var builder = new StringBuilder();
                    for (int i = a; i < b; i++) builder.Append(runes[i].ToString());
                    Push(builder.ToString());
                    break;
                }
                case 31: // INT_TO_STR
                {
                    object value = Pop();
                    if (!IsInt(value)) Fail("str needs an integer");
                    Push(((int)value).ToString(CultureInfo.InvariantCulture));
                    break;
                }
                case 32: // STR_TO_INT
                {
                    object value = Pop();
                    if (!IsString(value)) Fail("int needs a string");
                    if (!TryParseInteger((string)value, out int parsed)) Fail("invalid integer");
                    Push(parsed);
                    break;
                }
                case 33: // NEW_ARRAY
                {
                    int count = ReadU16();
                    var items = new List<object>(count);
                    for (int i = 0; i < count; i++) items.Insert(0, Pop());
                    Push(items);
                    break;
                }
                case 34: // NEW_OBJECT
                {
                    int count = ReadU16();
                    var tmp = new List<KeyValuePair<string, object>>(count);
                    for (int i = 0; i < count; i++)
                    {
                        object val = Pop();
                        object key = Pop();
                        if (!IsString(key)) Fail("object key must be a string");
                        tmp.Add(new KeyValuePair<string, object>((string)key, val));
                    }
                    tmp.Reverse();
                    var pairs = new List<KeyValuePair<string, object>>(count);
                    foreach (var kv in tmp)
                    {
                        bool found = false;
                        for (int i = 0; i < pairs.Count; i++)
                        {
                            if (pairs[i].Key == kv.Key)
                            {
                                pairs[i] = new KeyValuePair<string, object>(kv.Key, kv.Value);
                                found = true;
                                break;
                            }
                        }
                        if (!found) pairs.Add(kv);
                    }
                    Push(pairs);
                    break;
                }
                case 35: // INDEX_GET
                {
                    object key = Pop();
                    object obj = Pop();
                    if (obj is string s)
                    {
                        var runes = StringRunes(s);
                        if (!IsInt(key)) Fail("string index needs integer in range");
                        int i = (int)key;
                        if (i < 0 || i >= runes.Count) Fail("string index needs integer in range");
                        Push(runes[i].ToString());
                    }
                    else if (obj is List<object> list)
                    {
                        if (!IsInt(key)) Fail("array index needs integer in range");
                        int i = (int)key;
                        if (i < 0 || i >= list.Count) Fail("array index needs integer in range");
                        Push(list[i]);
                    }
                    else if (obj is List<KeyValuePair<string, object>> dict)
                    {
                        if (!IsString(key)) Fail("object key must be a string");
                        bool found = false;
                        foreach (var kv in dict)
                        {
                            if (kv.Key == (string)key)
                            {
                                Push(kv.Value);
                                found = true;
                                break;
                            }
                        }
                        if (!found) Fail("key not found in object");
                    }
                    else
                    {
                        Fail("index-get needs a string, array, or object");
                    }
                    break;
                }
                case 36: // INDEX_SET
                {
                    object val = Pop();
                    object key = Pop();
                    object obj = Pop();
                    if (obj is string)
                    {
                        Fail("cannot set index on a string (immutable)");
                    }
                    else if (obj is List<object> list)
                    {
                        if (!IsInt(key)) Fail("array index needs integer in range");
                        int i = (int)key;
                        if (i < 0 || i >= list.Count) Fail("array index needs integer in range");
                        list[i] = val;
                        Push(val);
                    }
                    else if (obj is List<KeyValuePair<string, object>> dict)
                    {
                        if (!IsString(key)) Fail("object key must be a string");
                        bool found = false;
                        for (int i = 0; i < dict.Count; i++)
                        {
                            if (dict[i].Key == (string)key)
                            {
                                dict[i] = new KeyValuePair<string, object>((string)key, val);
                                found = true;
                                break;
                            }
                        }
                        if (!found) dict.Add(new KeyValuePair<string, object>((string)key, val));
                        Push(val);
                    }
                    else
                    {
                        Fail("index-set needs a list or object");
                    }
                    break;
                }
                case 37: // LEN
                {
                    object obj = Pop();
                    if (obj is string s) Push(StringRunes(s).Count);
                    else if (obj is List<object> list) Push(list.Count);
                    else if (obj is List<KeyValuePair<string, object>> dict) Push(dict.Count);
                    else Fail("len needs a string, array, or object");
                    break;
                }
                case 38: // LOAD_GLOBAL
                {
                    int slot = ReadU16();
                    var globalSlots = frames[0].Slots;
                    if (slot >= globalSlots.Count) Fail("global slot does not exist");
                    Push(globalSlots[slot]);
                    break;
                }
                case 39: // STORE_GLOBAL
                {
                    int slot = ReadU16();
                    object value = Pop();
                    var globalSlots = frames[0].Slots;
                    if (slot > globalSlots.Count) Fail("global slots must be contiguous");
                    if (slot == globalSlots.Count) globalSlots.Add(value);
                    else globalSlots[slot] = value;
                    break;
                }
                case 40: // INPUT
                {
                    string prompt = Text(Pop());
                    if (!string.IsNullOrEmpty(prompt))
                    {
                        output.Write(prompt);
                        output.Flush();
                    }
                    string line;
                    try { line = input.ReadLine(); }
                    catch { line = null; }
                    Push(line);
                    break;
                }
                default:
                    Fail("unknown opcode");
                    break;
            }
        }
    }

    private static uint ReadU32(byte[] data, int position)
    {
        if (position + 4 > data.Length)
            throw new InvalidDataException("truncated bytecode");
        return (uint)(data[position]
            | (data[position + 1] << 8)
            | (data[position + 2] << 16)
            | (data[position + 3] << 24));
    }
}
