using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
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

    private sealed class DecodedOp
    {
        public int Offset;
        public int Opcode;
        public int Size;
        public int Value;
        public int Slot;
        public long Target;
        public bool HasTarget;
        public int Argc;
    }

    private sealed class FrameResult
    {
        public List<string> Problems = new();
        public HashSet<int> Visited = new();
    }

    private sealed class ValidationResult
    {
        public List<string> Problems = new();
        public HashSet<int> Entries = new();
    }

    private static ValidationResult VerifyFailure(string message)
    {
        var result = new ValidationResult();
        result.Problems.Add(message);
        return result;
    }

    private static Dictionary<int, int> PreviousOpcodes(List<DecodedOp> instructions)
    {
        var previous = new Dictionary<int, int>();
        for (int index = 1; index < instructions.Count; index++)
        {
            DecodedOp prior = instructions[index - 1];
            DecodedOp current = instructions[index];
            if (prior.Offset + prior.Size == current.Offset)
                previous[current.Offset] = prior.Opcode;
        }
        return previous;
    }

    private static bool FunctionEntryPoint(
        long target,
        int codeLength,
        int mainHalt,
        int firstEntry,
        HashSet<int> starts,
        Dictionary<int, int> previous)
    {
        if (target < 0 || target >= codeLength || target <= mainHalt ||
            !starts.Contains((int)target))
            return false;
        if (firstEntry >= 0 && target == firstEntry)
            return true;
        return previous.TryGetValue((int)target, out int opcode) && opcode == 21;
    }

    private static int PrologueSlots(
        List<DecodedOp> instructions,
        Dictionary<int, int> byOffset,
        int entry)
    {
        if (!byOffset.TryGetValue(entry, out int index) || index + 1 >= instructions.Count)
            return -1;
        DecodedOp first = instructions[index];
        DecodedOp second = instructions[index + 1];
        if (first.Opcode == 1 && first.Value == 0 && second.Opcode == 7 &&
            second.Offset == first.Offset + first.Size)
            return second.Slot;
        return -1;
    }

    private static int InitialSlotsForEntry(
        List<DecodedOp> instructions,
        Dictionary<int, int> byOffset,
        HashSet<int> starts,
        int entry)
    {
        int prologue = PrologueSlots(instructions, byOffset, entry);
        if (prologue >= 0)
            return prologue;
        var seen = new HashSet<int>();
        var queue = new Stack<int>();
        queue.Push(entry);
        int highest = -1;
        while (queue.Count > 0)
        {
            int offset = queue.Pop();
            if (!seen.Add(offset))
                continue;
            if (!byOffset.TryGetValue(offset, out int index))
                continue;
            DecodedOp instruction = instructions[index];
            if (instruction.Opcode == 6 || instruction.Opcode == 7)
                highest = Math.Max(highest, instruction.Slot);
            if (instruction.Opcode == 0 || instruction.Opcode == 21)
                continue;
            if (instruction.HasTarget && instruction.Target >= 0 && instruction.Target < int.MaxValue &&
                starts.Contains((int)instruction.Target))
                queue.Push((int)instruction.Target);
            int next = instruction.Offset + instruction.Size;
            if (starts.Contains(next))
                queue.Push(next);
        }
        return highest + 1;
    }

    private static FrameResult AnalyzeFrame(
        List<DecodedOp> instructions,
        Dictionary<int, int> byOffset,
        HashSet<int> starts,
        Dictionary<int, int> previous,
        int codeLength,
        int entry,
        int initialSlots,
        bool isMain,
        int mainHalt,
        int firstEntry,
        bool legacy)
    {
        var result = new FrameResult();
        var states = new Dictionary<int, (int Depth, int Slots)>();
        states[entry] = (0, initialSlots);
        var queue = new Stack<int>();
        queue.Push(entry);

        void AddProblem(string message)
        {
            if (!result.Problems.Contains(message))
                result.Problems.Add(message);
        }

        void Enqueue(long targetValue, (int Depth, int Slots) state, string source)
        {
            if (targetValue < 0 || targetValue >= codeLength)
            {
                AddProblem($"{source} target is outside the bytecode");
                return;
            }
            int target = (int)targetValue;
            if (!starts.Contains(target))
            {
                AddProblem($"{source} target is not an instruction boundary");
                return;
            }
            if (isMain)
            {
                if (target > mainHalt)
                {
                    AddProblem($"{source} crosses a function boundary");
                    return;
                }
            }
            else if (target <= mainHalt)
            {
                AddProblem($"{source} crosses a function boundary");
                return;
            }
            if (!states.TryGetValue(target, out var old))
            {
                states[target] = state;
                queue.Push(target);
                return;
            }
            if (old.Depth != state.Depth)
                AddProblem($"stack depth mismatch at code offset {target}");
            else if (old.Slots != state.Slots)
                AddProblem($"slot count mismatch at code offset {target}");
        }

        bool Need(int depth, int count)
        {
            if (depth < count)
            {
                AddProblem("stack underflow");
                return false;
            }
            return true;
        }

        while (queue.Count > 0 && result.Problems.Count == 0)
        {
            int offset = queue.Pop();
            if (!byOffset.TryGetValue(offset, out int opIndex))
            {
                AddProblem("invalid instruction offset");
                continue;
            }
            DecodedOp instruction = instructions[opIndex];
            var state = states[offset];
            int depth = state.Depth;
            int slotCount = state.Slots;
            int nextDepth = depth;
            int nextSlots = slotCount;
            int opcode = instruction.Opcode;

            if (opcode == 0)
            {
                if (!isMain)
                    AddProblem("HALT inside a function");
                else if (!legacy && offset != mainHalt)
                    AddProblem("HALT inside a function");
                else if (depth != 0)
                    AddProblem("nonempty stack at HALT");
                continue;
            }
            if (opcode == 21)
            {
                if (isMain)
                    AddProblem("RET outside a function");
                else if (depth != 1)
                    AddProblem("RET needs exactly one return value");
                continue;
            }
            if (opcode == 1 || opcode == 23)
            {
                nextDepth = depth + 1;
                if (nextDepth > MaxStack)
                {
                    AddProblem("stack overflow");
                    continue;
                }
            }
            else if (opcode == 6)
            {
                if (instruction.Slot >= slotCount)
                {
                    AddProblem("slot does not exist");
                    continue;
                }
                nextDepth = depth + 1;
                if (nextDepth > MaxStack)
                {
                    AddProblem("stack overflow");
                    continue;
                }
            }
            else if (opcode == 7)
            {
                if (!Need(depth, 1))
                    continue;
                if (instruction.Slot > slotCount)
                {
                    AddProblem("slots must be contiguous");
                    continue;
                }
                if (instruction.Slot == slotCount)
                {
                    if (slotCount >= MaxSlots)
                    {
                        AddProblem("too many slots");
                        continue;
                    }
                    nextSlots = slotCount + 1;
                }
                nextDepth = depth - 1;
            }
            else if (opcode == 8 || opcode == 9 || opcode == 10)
            {
                if (opcode == 9 || opcode == 10)
                {
                    if (!Need(depth, 1))
                        continue;
                    nextDepth = depth - 1;
                }
                if (!instruction.HasTarget)
                {
                    AddProblem("invalid jump target");
                    continue;
                }
                Enqueue(instruction.Target, (nextDepth, nextSlots), "jump");
                if (opcode != 8)
                    Enqueue(offset + instruction.Size, (nextDepth, nextSlots), "control flow");
                continue;
            }
            else if (opcode == 2 || opcode == 3 || opcode == 4 || opcode == 11 ||
                     opcode == 12 || opcode == 13 || opcode == 14 || opcode == 15 ||
                     opcode == 16 || opcode == 26 || opcode == 27 || opcode == 24)
            {
                if (!Need(depth, 2))
                    continue;
                nextDepth = depth - 1;
            }
            else if (opcode == 17 || opcode == 25)
            {
                if (!Need(depth, 1))
                    continue;
            }
            else if (opcode == 18)
            {
                if (!Need(depth, 1))
                    continue;
                nextDepth = depth + 1;
                if (nextDepth > MaxStack)
                {
                    AddProblem("stack overflow");
                    continue;
                }
            }
            else if (opcode == 19 || opcode == 5)
            {
                if (!Need(depth, 1))
                    continue;
                nextDepth = depth - 1;
            }
            else if (opcode == 20)
            {
                if (!instruction.HasTarget ||
                    !FunctionEntryPoint(instruction.Target, codeLength, mainHalt,
                        firstEntry, starts, previous))
                {
                    AddProblem($"CALL at {offset} targets {(instruction.HasTarget ? instruction.Target.ToString() : "null")}, which is not a function entry");
                    continue;
                }
                if (!Need(depth, instruction.Argc))
                    continue;
                nextDepth = depth - instruction.Argc + 1;
                if (nextDepth > MaxStack)
                {
                    AddProblem("stack overflow");
                    continue;
                }
            }
            else if (opcode == 22)
            {
                if (!Need(depth, instruction.Argc + 1))
                    continue;
                nextDepth = depth - instruction.Argc;
            }
            else
            {
                AddProblem($"unknown opcode {opcode}");
                continue;
            }

            if (nextDepth < 0 || nextDepth > MaxStack)
            {
                AddProblem(nextDepth < 0 ? "stack underflow" : "stack overflow");
                continue;
            }
            if (nextSlots < 0 || nextSlots > MaxSlots)
            {
                AddProblem("too many slots");
                continue;
            }
            int fallthrough = offset + instruction.Size;
            if (fallthrough >= codeLength)
            {
                AddProblem(isMain ? "missing HALT" : "function does not return");
                continue;
            }
            Enqueue(fallthrough, (nextDepth, nextSlots), "control flow");
        }
        result.Visited = new HashSet<int>(states.Keys);
        return result;
    }

    private static ValidationResult VerifyBytecode(byte[] data)
    {
        if (data.Length < 4)
            return VerifyFailure("truncated bytecode");
        bool legacy = data[0] == 'F' && data[1] == 'U' && data[2] == 'S' && data[3] == '1';
        bool modern = data[0] == 'F' && data[1] == 'U' && data[2] == 'S' && data[3] == '2';
        if (!legacy && !modern)
            return VerifyFailure("invalid FUS2 header");

        int codeStart = 4;
        int jumpBase = 4;
        var lines = new List<(uint Offset, uint Line)>();
        if (modern)
        {
            if (data.Length < 9)
                return VerifyFailure("truncated bytecode");
            if (data[4] != 1)
                return VerifyFailure($"unsupported FUS2 version {data[4]}");
            uint count = ReadU32(data, 5);
            long start = 9L + (long)count * 8;
            if (start > data.Length)
                return VerifyFailure("truncated line table");
            codeStart = (int)start;
            for (long index = 0; index < count; index++)
            {
                lines.Add((ReadU32(data, 9 + (int)index * 8), ReadU32(data, 13 + (int)index * 8)));
            }
            jumpBase = 0;
        }

        int codeLength = data.Length - codeStart;
        if (codeLength == 0)
            return VerifyFailure("empty code section");
        byte[] code = new byte[codeLength];
        Array.Copy(data, codeStart, code, 0, codeLength);
        var instructions = new List<DecodedOp>();
        int position = 0;
        int ReadU16()
        {
            if (position + 2 > codeLength)
                throw new InvalidDataException("truncated bytecode");
            int value = code[position] | (code[position + 1] << 8);
            position += 2;
            return value;
        }
        int ReadI32()
        {
            if (position + 4 > codeLength)
                throw new InvalidDataException("truncated bytecode");
            int value = code[position] | (code[position + 1] << 8) |
                (code[position + 2] << 16) | (code[position + 3] << 24);
            position += 4;
            return value;
        }
        try
        {
            while (position < codeLength)
            {
                var instruction = new DecodedOp { Offset = position };
                int opcode = code[position++];
                instruction.Opcode = opcode;
                if (opcode == 1)
                {
                    instruction.Value = ReadI32();
                }
                else if (opcode == 8 || opcode == 9 || opcode == 10)
                {
                    instruction.Target = (long)ReadI32() - jumpBase;
                    instruction.HasTarget = true;
                }
                else if (opcode == 20)
                {
                    instruction.Target = (long)ReadI32() - jumpBase;
                    instruction.HasTarget = true;
                    if (position >= codeLength)
                        throw new InvalidDataException("truncated bytecode");
                    instruction.Argc = code[position++];
                }
                else if (opcode == 22)
                {
                    if (position >= codeLength)
                        throw new InvalidDataException("truncated bytecode");
                    instruction.Argc = code[position++];
                }
                else if (opcode == 6 || opcode == 7)
                {
                    instruction.Slot = ReadU16();
                }
                else if (opcode == 23)
                {
                    int length = ReadU16();
                    if (position + length > codeLength)
                        throw new InvalidDataException("truncated string literal");
                    try
                    {
                        new UTF8Encoding(false, true).GetString(code, position, length);
                    }
                    catch (DecoderFallbackException)
                    {
                        throw new InvalidDataException("string literal is not valid UTF-8");
                    }
                    position += length;
                }
                else if (opcode > 27)
                {
                    throw new InvalidDataException($"unknown opcode {opcode} at code offset {instruction.Offset}");
                }
                instruction.Size = position - instruction.Offset;
                instructions.Add(instruction);
            }
        }
        catch (InvalidDataException error)
        {
            return VerifyFailure(error.Message);
        }

        var problems = new List<string>();
        var starts = new HashSet<int>();
        var byOffset = new Dictionary<int, int>();
        for (int index = 0; index < instructions.Count; index++)
        {
            starts.Add(instructions[index].Offset);
            byOffset[instructions[index].Offset] = index;
        }
        Dictionary<int, int> previous = PreviousOpcodes(instructions);
        foreach (DecodedOp instruction in instructions)
        {
            if (!instruction.HasTarget)
                continue;
            string mnemonic = instruction.Opcode == 8 ? "JMP" :
                instruction.Opcode == 9 ? "JZ" :
                instruction.Opcode == 10 ? "JNZ" : "CALL";
            string label = instruction.Opcode >= 8 && instruction.Opcode <= 10
                ? "jump target" : "call target";
            if (instruction.Target < 0 || instruction.Target >= codeLength)
            {
                problems.Add($"{mnemonic} at {instruction.Offset} has {label} {instruction.Target}, outside the code section");
            }
            else if (!starts.Contains((int)instruction.Target))
            {
                problems.Add($"{mnemonic} at {instruction.Offset} has {label} {instruction.Target}, which is not an instruction boundary");
            }
        }
        if (code[codeLength - 1] != 0 && code[codeLength - 1] != 21)
            problems.Add("code does not end with HALT or RET");
        var halts = new List<DecodedOp>();
        foreach (DecodedOp instruction in instructions)
            if (instruction.Opcode == 0)
                halts.Add(instruction);
        if (legacy)
        {
            if (halts.Count == 0)
                problems.Add("code section has no HALT");
            else if (halts[^1].Offset != codeLength - 1)
                problems.Add("trailing bytes after HALT");
        }
        else if (halts.Count == 0)
        {
            problems.Add("code section has no HALT");
        }
        else if (halts.Count != 1)
        {
            problems.Add("code section must have one HALT");
        }
        long lastOffset = -1;
        foreach (var line in lines)
        {
            if ((long)line.Offset < lastOffset)
                problems.Add("line table is not sorted");
            lastOffset = line.Offset;
            if (line.Offset > codeLength)
                problems.Add("line table points past the code section");
            else if (line.Offset < codeLength && !starts.Contains((int)line.Offset))
                problems.Add($"line table offset {line.Offset} is not an instruction boundary");
        }
        if (problems.Count > 0)
            return new ValidationResult { Problems = problems };

        int mainHalt = legacy ? codeLength - 1 : halts[0].Offset;
        int firstEntry = !legacy && mainHalt + 1 < codeLength ? mainHalt + 1 : -1;
        var directArgcs = new Dictionary<int, HashSet<int>>();
        foreach (DecodedOp instruction in instructions)
        {
            if (instruction.Opcode != 20)
                continue;
            if (!instruction.HasTarget ||
                !FunctionEntryPoint(instruction.Target, codeLength, mainHalt, firstEntry, starts, previous))
            {
                problems.Add($"CALL at {instruction.Offset} targets {(instruction.HasTarget ? instruction.Target.ToString() : "null")}, which is not a function entry");
                continue;
            }
            int target = (int)instruction.Target;
            if (!directArgcs.TryGetValue(target, out var argcs))
            {
                argcs = new HashSet<int>();
                directArgcs[target] = argcs;
            }
            argcs.Add(instruction.Argc);
            int prologue = PrologueSlots(instructions, byOffset, target);
            if (prologue >= 0 && instruction.Argc != prologue)
            {
                problems.Add($"CALL at {instruction.Offset} passes {instruction.Argc} argument(s), but function entry {target} expects {prologue}");
            }
        }
        foreach (var entry in directArgcs)
        {
            if (entry.Value.Count > 1)
                problems.Add($"conflicting argument counts at function entry {entry.Key}");
        }
        if (problems.Count > 0)
            return new ValidationResult { Problems = problems };

        FrameResult main = AnalyzeFrame(instructions, byOffset, starts, previous, codeLength,
            0, 0, true, mainHalt, firstEntry, legacy);
        if (main.Problems.Count > 0)
            return new ValidationResult { Problems = main.Problems };

        var hardEntries = new Dictionary<int, int>();
        if (firstEntry >= 0)
            hardEntries[firstEntry] = -1;
        foreach (var entry in directArgcs)
            hardEntries[entry.Key] = entry.Value.First();
        var hardKeys = new List<int>(hardEntries.Keys);
        hardKeys.Sort();
        foreach (int entry in hardKeys)
        {
            if (hardEntries[entry] < 0)
                hardEntries[entry] = InitialSlotsForEntry(instructions, byOffset, starts, entry);
        }

        var candidates = new HashSet<int>();
        foreach (DecodedOp instruction in instructions)
        {
            if (instruction.Opcode != 1 || instruction.Value >= 0)
                continue;
            long target = -(long)instruction.Value - 1;
            if (target < 0 || target > int.MaxValue)
                continue;
            int offset = (int)target;
            if (hardEntries.ContainsKey(offset) || main.Visited.Contains(offset))
                continue;
            if (FunctionEntryPoint(target, codeLength, mainHalt, firstEntry, starts, previous))
                candidates.Add(offset);
        }

        var accepted = new HashSet<int>(hardEntries.Keys);
        var covered = new HashSet<int>(main.Visited);
        bool Intersects(HashSet<int> left, HashSet<int> right)
        {
            foreach (int value in left)
                if (right.Contains(value))
                    return true;
            return false;
        }
        foreach (int entry in hardKeys)
        {
            if (covered.Contains(entry))
            {
                problems.Add($"function entry {entry} overlaps another frame");
                continue;
            }
            FrameResult frame = AnalyzeFrame(instructions, byOffset, starts, previous, codeLength,
                entry, hardEntries[entry], false, mainHalt, firstEntry, legacy);
            if (frame.Problems.Count > 0)
            {
                problems.AddRange(frame.Problems);
                continue;
            }
            if (Intersects(frame.Visited, covered))
            {
                problems.Add($"function entry {entry} overlaps another frame");
                continue;
            }
            covered.UnionWith(frame.Visited);
        }
        var candidateList = new List<int>(candidates);
        candidateList.Sort();
        foreach (int entry in candidateList)
        {
            if (accepted.Contains(entry))
                continue;
            int initial = InitialSlotsForEntry(instructions, byOffset, starts, entry);
            FrameResult frame = AnalyzeFrame(instructions, byOffset, starts, previous, codeLength,
                entry, initial, false, mainHalt, firstEntry, legacy);
            if (frame.Problems.Count > 0)
                continue;
            if (covered.Contains(entry) || Intersects(frame.Visited, covered))
                continue;
            accepted.Add(entry);
            covered.UnionWith(frame.Visited);
        }
        return new ValidationResult { Problems = problems, Entries = accepted };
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
            Run(File.ReadAllBytes(args[0]));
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

    private static void Run(byte[] data)
    {
        ValidationResult validation = VerifyBytecode(data);
        if (validation.Problems.Count > 0)
            throw new InvalidDataException(validation.Problems[0]);
        HashSet<int> entries = validation.Entries;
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
        static bool Truthy(object value) => value is int number ? number != 0 : ((string)value).Length > 0;
        static string Text(object value) => value is int number
            ? number.ToString(CultureInfo.InvariantCulture)
            : (string)value;
        static string TypeName(object value) => value is int ? "int" : "string";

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
            if (!entries.Contains(target))
                Fail("call target is not a function entry");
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
                    Console.WriteLine(Text(Pop()));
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
                        result = Equals(left, right);
                    else if (opcode == 12)
                        result = !Equals(left, right);
                    else
                    {
                        if (IsInt(left) != IsInt(right))
                            Fail($"cannot compare {TypeName(left)} and {TypeName(right)}");
                        if (IsInt(left))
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
                        else
                        {
                            string a = (string)left;
                            string b = (string)right;
                            result = opcode switch
                            {
                                13 => string.CompareOrdinal(a, b) < 0,
                                14 => string.CompareOrdinal(a, b) <= 0,
                                15 => string.CompareOrdinal(a, b) > 0,
                                _ => string.CompareOrdinal(a, b) >= 0,
                            };
                        }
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
                    int target = ReadI32();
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
