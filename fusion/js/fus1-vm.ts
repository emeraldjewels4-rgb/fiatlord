import { readFileSync, readSync } from "node:fs";

const I32_MIN = -(1n << 31n);
const I32_MAX = (1n << 31n) - 1n;
const MAX_STACK = 4096;
const MAX_FRAMES = 256;
const MAX_SLOTS = 65536;
const MAX_STEPS = 16_000_000;

type Value = bigint | string | Value[] | Map<string, Value> | null;

interface Frame {
  pc: number;
  slots: Value[];
}

function fail(message: string): never {
  throw new Error(message);
}

const isNull = (value: Value): value is null => value === null;
const isInt = (value: Value): value is bigint => typeof value === "bigint";
const isString = (value: Value): value is string => typeof value === "string";
const isArray = (value: Value): value is Value[] => Array.isArray(value);
const isObject = (value: Value): value is Map<string, Value> => value instanceof Map;

const truthy = (value: Value): boolean => {
  if (isNull(value)) return false;
  if (isInt(value)) return value !== 0n;
  if (isString(value)) return value.length > 0;
  if (isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return false;
};

const text = (value: Value): string => {
  if (isNull(value)) return "null";
  if (isInt(value)) return value.toString();
  if (isString(value)) return value;
  if (isArray(value)) return "[" + value.map(text).join(", ") + "]";
  if (isObject(value)) {
    return (
      "{" +
      Array.from(value.entries())
        .map(([k, v]) => `"${k}": ${text(v)}`)
        .join(", ") +
      "}"
    );
  }
  return String(value);
};

const typeName = (value: Value): string => {
  if (isNull(value)) return "null";
  if (isInt(value)) return "int";
  if (isString(value)) return "string";
  if (isArray(value)) return "array";
  if (isObject(value)) return "object";
  return "unknown";
};

function deepEqual(a: Value, b: Value): boolean {
  if (isNull(a) && isNull(b)) return true;
  if (isInt(a) && isInt(b)) return a === b;
  if (isString(a) && isString(b)) return a === b;
  if (isArray(a) && isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !deepEqual(v, b.get(k)!)) return false;
    }
    return true;
  }
  return false;
}

const chars = (value: string): string[] => Array.from(value);

const UNICODE_DIGITS: { [key: string]: string } = {
  "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4",
  "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9",
  "₀": "0", "₁": "1", "₂": "2", "₃": "3", "₄": "4",
  "₅": "5", "₆": "6", "₇": "7", "₈": "8", "₉": "9",
};

function normalizeDigits(value: string): string | null {
  let out = "";
  for (const char of value) {
    const mapped = UNICODE_DIGITS[char];
    if (mapped !== undefined) out += mapped;
    else if (char >= "0" && char <= "9") out += char;
    else if (/\p{Nd}/u.test(char)) return null;
    else out += char;
  }
  return out;
}

function compareText(a: string, b: string): number {
  const left = chars(a);
  const right = chars(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const x = left[index].codePointAt(0)!;
    const y = right[index].codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

function validateCode(code: Uint8Array): void {
  let position = 0;
  const require = (count: number): void => {
    if (position + count > code.length) fail("truncated bytecode");
  };
  while (position < code.length) {
    const start = position;
    const opcode = code[position++];
    switch (opcode) {
      case 1: // PUSH_I32
      case 8: // JMP
      case 9: // JZ
      case 10: // JNZ
        require(4);
        position += 4;
        break;
      case 20: // CALL
        require(5);
        position += 5;
        break;
      case 22: // CALL_INDIRECT
        require(1);
        position += 1;
        break;
      case 6: // LOAD_U16
      case 7: // STORE_U16
      case 33: // NEW_ARRAY
      case 34: // NEW_OBJECT
      case 38: // LOAD_GLOBAL
      case 39: // STORE_GLOBAL
        require(2);
        position += 2;
        break;
      case 23: { // PUSH_STR
        require(2);
        const length = code[position] | (code[position + 1] << 8);
        position += 2;
        if (position + length > code.length) fail("truncated string literal");
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(
            code.subarray(position, position + length),
          );
        } catch {
          fail("string literal is not valid UTF-8");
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
        fail(`unknown opcode ${opcode} at code offset ${start}`);
    }
  }
}

export function runBytecode(bytes: Uint8Array): void {
  const input = Buffer.from(bytes);

  let codeStart: number;
  let jumpBase: number;
  let version: number;
  let legacy = false;
  const lineOffsets: number[] = [];
  const lineValues: number[] = [];

  if (input.subarray(0, 4).toString() === "FUS1") {
    version = 1;
    legacy = true;
    codeStart = 4;
    jumpBase = 4;
  } else if (input.subarray(0, 4).toString() === "FUS2") {
    if (input.length < 9) fail("truncated bytecode");
    version = input[4];
    if (version !== 1) fail(`unsupported FUS2 version ${version}`);
    const count = input.readUInt32LE(5);
    codeStart = 9 + count * 8;
    if (codeStart > input.length) fail("truncated line table");
    for (let index = 0; index < count; index += 1) {
      lineOffsets.push(input.readUInt32LE(9 + index * 8));
      lineValues.push(input.readUInt32LE(13 + index * 8));
    }
    jumpBase = 0;
  } else {
    fail("invalid FUS2 header");
  }

  const code = input.subarray(codeStart);
  validateCode(code);
  let position = 0;
  let steps = 0;
  const stack: Value[] = [];
  const frames: Frame[] = [{ pc: 0, slots: [] }];
  let current = 0;

  const lineFor = (offset: number): number | null => {
    let low = 0;
    let high = lineOffsets.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (lineOffsets[middle] <= offset) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found < 0 ? null : lineValues[found];
  };

  const failHere = (message: string): never => {
    const line = lineFor(current);
    fail(line === null ? message : `line ${line}: ${message}`);
  };

  const pop = (): Value => {
    if (stack.length === 0) failHere("stack underflow");
    return stack.pop()!;
  };

  const push = (value: Value): void => {
    if (stack.length >= MAX_STACK) failHere("stack overflow");
    stack.push(value);
  };

  const readU16 = (): number => {
    if (position + 2 > code.length) failHere("truncated bytecode");
    const value = code.readUInt16LE(position);
    position += 2;
    return value;
  };

  const readI32 = (): bigint => {
    if (position + 4 > code.length) failHere("truncated bytecode");
    const value = code.readInt32LE(position);
    position += 4;
    return BigInt(value);
  };

  const checked = (value: bigint): bigint => {
    if (value < I32_MIN || value > I32_MAX) failHere("signed int32 overflow");
    return value;
  };

  const slots = (): Value[] => frames[frames.length - 1].slots;

  const call = (target: number, argc: number): void => {
    if (target < 0 || target >= code.length) {
      failHere("call target is outside the bytecode");
    }
    if (frames.length >= MAX_FRAMES) failHere("call stack overflow");
    const args: Value[] = [];
    for (let index = 0; index < argc; index += 1) args.push(pop());
    args.reverse();
    frames[frames.length - 1].pc = position;
    frames.push({ pc: target, slots: args });
    position = target;
  };

  const staticNumber = (value: bigint): number => {
    if (value < 0n || value > Number.MAX_SAFE_INTEGER) failHere("index out of range");
    return Number(value);
  };

  for (;;) {
    steps += 1;
    if (steps > MAX_STEPS) failHere("instruction limit exceeded");
    if (position >= code.length) failHere("missing HALT");
    current = position;
    const opcode = code[position];
    position += 1;

    switch (opcode) {
      case 0: // HALT
        if (frames.length !== 1) failHere("HALT inside a function");
        if (legacy && position !== code.length) failHere("trailing bytes after HALT");
        if (stack.length !== 0) failHere("nonempty stack at HALT");
        return;
      case 1: // PUSH_I32
        push(readI32());
        break;
      case 41: // PUSH_NULL
        push(null);
        break;
      case 2: { // ADD
        const right = pop();
        const left = pop();
        if (isInt(left) && isInt(right)) push(checked(left + right));
        else if (isString(left) && isString(right)) push(left + right);
        else failHere(`cannot add ${typeName(left)} and ${typeName(right)}`);
        break;
      }
      case 3: { // SUB
        const right = pop();
        const left = pop();
        if (!isInt(left) || !isInt(right)) failHere("'-' needs two integers");
        push(checked(left - right));
        break;
      }
      case 4: { // MUL
        const right = pop();
        const left = pop();
        if (!isInt(left) || !isInt(right)) failHere("'*' needs two integers");
        push(checked(left * right));
        break;
      }
      case 5: // PRINT
        console.log(text(pop()));
        break;
      case 6: { // LOAD_U16
        const slot = readU16();
        const currentSlots = slots();
        if (slot >= currentSlots.length) failHere("slot does not exist");
        push(currentSlots[slot]);
        break;
      }
      case 7: { // STORE_U16
        const slot = readU16();
        const currentSlots = slots();
        if (slot > currentSlots.length) failHere("slots must be contiguous");
        const value = pop();
        if (slot === currentSlots.length) currentSlots.push(value);
        else currentSlots[slot] = value;
        break;
      }
      case 8: // JMP
      case 9: // JZ
      case 10: { // JNZ
        const target = Number(readI32()) - jumpBase;
        if (target < 0 || target >= code.length) failHere("jump target is outside the bytecode");
        const take =
          opcode === 8 ||
          (opcode === 9 && !truthy(pop())) ||
          (opcode === 10 && truthy(pop()));
        if (take) position = target;
        break;
      }
      case 11: // EQ
      case 12: { // NE
        const right = pop();
        const left = pop();
        const result = deepEqual(left, right);
        push(result === (opcode === 11) ? 1n : 0n);
        break;
      }
      case 13: // LT
      case 14: // LE
      case 15: // GT
      case 16: { // GE
        const right = pop();
        const left = pop();
        if (isInt(left) && isInt(right)) {
          const a = left;
          const b = right;
          const result =
            opcode === 13 ? a < b :
            opcode === 14 ? a <= b :
            opcode === 15 ? a > b : a >= b;
          push(result ? 1n : 0n);
        } else if (isString(left) && isString(right)) {
          const a = left;
          const b = right;
          const order = compareText(a, b);
          const result =
            opcode === 13 ? order < 0 :
            opcode === 14 ? order <= 0 :
            opcode === 15 ? order > 0 : order >= 0;
          push(result ? 1n : 0n);
        } else {
          failHere(`cannot compare ${typeName(left)} and ${typeName(right)}`);
        }
        break;
      }
      case 17: { // NOT
        push(truthy(pop()) ? 0n : 1n);
        break;
      }
      case 18: { // DUP
        if (stack.length === 0) failHere("stack underflow");
        push(stack[stack.length - 1]);
        break;
      }
      case 19: // POP
        pop();
        break;
      case 20: { // CALL
        const target = Number(readI32()) - jumpBase;
        if (position >= code.length) failHere("truncated bytecode");
        const argc = code[position];
        position += 1;
        call(target, argc);
        break;
      }
      case 21: { // RET
        const value = pop();
        if (frames.length === 1) failHere("RET outside a function");
        frames[frames.length - 1].pc = position;
        frames.pop();
        position = frames[frames.length - 1].pc;
        push(value);
        break;
      }
      case 22: { // CALL_INDIRECT
        if (position >= code.length) failHere("truncated bytecode");
        const argc = code[position];
        position += 1;
        const target = pop();
        if (!isInt(target) || target >= 0n) failHere("call target must be a function reference");
        const offset = -Number(target) - 1;
        if (offset < 0 || offset >= code.length) failHere("call target is outside the bytecode");
        call(offset, argc);
        break;
      }
      case 23: { // PUSH_STR
        const length = readU16();
        if (position + length > code.length) failHere("truncated string");
        let str: string;
        try {
          str = new TextDecoder("utf-8", { fatal: true }).decode(
            code.subarray(position, position + length),
          );
        } catch {
          failHere("string literal is not valid UTF-8");
        }
        position += length;
        push(str);
        break;
      }
      case 24: { // CONCAT
        const right = pop();
        const left = pop();
        push(text(left) + text(right));
        break;
      }
      case 25: { // ABS
        const value = pop();
        if (!isInt(value)) failHere("abs needs an integer");
        push(checked(value < 0n ? -value : value));
        break;
      }
      case 26: // MIN
      case 27: { // MAX
        const right = pop();
        const left = pop();
        if (!isInt(left) || !isInt(right)) failHere(opcode === 26 ? "min needs two integers" : "max needs two integers");
        push(opcode === 26 ? (left <= right ? left : right) : (left >= right ? left : right));
        break;
      }
      case 28: { // STR_LEN
        const s = pop();
        if (!isString(s)) failHere("len needs a string");
        push(BigInt(chars(s).length));
        break;
      }
      case 29: { // STR_AT
        const idx = pop();
        const s = pop();
        if (!isInt(idx) || !isString(s)) failHere("index needs an integer and a string");
        const list = chars(s);
        if (idx < 0n || idx >= BigInt(list.length)) failHere("index out of range");
        push(list[Number(idx)]);
        break;
      }
      case 30: { // STR_SLICE
        const end = pop();
        const start = pop();
        const s = pop();
        if (!isInt(start) || !isInt(end) || !isString(s)) failHere("slice needs two integers and a string");
        const list = chars(s);
        if (start < 0n || end > BigInt(list.length) || start > end) failHere("slice out of range");
        push(list.slice(Number(start), Number(end)).join(""));
        break;
      }
      case 31: { // INT_TO_STR
        const v = pop();
        if (!isInt(v)) failHere("str needs an integer");
        push(v.toString());
        break;
      }
      case 32: { // STR_TO_INT
        const s = pop();
        if (!isString(s)) failHere("int needs a string");
        const normalized = normalizeDigits(s.trim());
        if (normalized === null || !/^[+-]?[0-9]+$/.test(normalized)) {
          failHere("invalid integer");
        }
        const digits = normalized.startsWith("+") ? normalized.slice(1) : normalized;
        push(BigInt(digits));
        break;
      }
      case 33: { // NEW_ARRAY
        const count = readU16();
        const items: Value[] = [];
        for (let i = 0; i < count; i++) items.unshift(pop());
        push(items);
        break;
      }
      case 34: { // NEW_OBJECT
        const count = readU16();
        const pairsList: [string, Value][] = [];
        for (let i = 0; i < count; i++) {
          const val = pop();
          const key = pop();
          if (!isString(key)) failHere("object key must be a string");
          pairsList.push([key, val]);
        }
        pairsList.reverse();
        const pairs = new Map<string, Value>();
        for (const [key, val] of pairsList) {
          pairs.set(key, val);
        }
        push(pairs);
        break;
      }
      case 35: { // INDEX_GET
        const key = pop();
        const obj = pop();
        if (isString(obj)) {
          const list = chars(obj);
          if (!isInt(key) || key < 0n || key >= BigInt(list.length)) failHere("string index needs integer in range");
          push(list[Number(key)]);
        } else if (isArray(obj)) {
          if (!isInt(key) || key < 0n || key >= obj.length) failHere("array index needs integer in range");
          push(obj[Number(key)]);
        } else if (isObject(obj)) {
          if (!isString(key)) failHere("object key must be a string");
          if (!obj.has(key)) failHere("key not found in object");
          push(obj.get(key)!);
        } else {
          failHere("index-get needs a string, array, or object");
        }
        break;
      }
      case 36: { // INDEX_SET
        const val = pop();
        const key = pop();
        const obj = pop();
        if (isString(obj)) {
          failHere("cannot set index on a string (immutable)");
        } else if (isArray(obj)) {
          if (!isInt(key) || key < 0n || key >= obj.length) failHere("array index needs integer in range");
          obj[Number(key)] = val;
          push(val);
        } else if (isObject(obj)) {
          if (!isString(key)) failHere("object key must be a string");
          obj.set(key, val);
          push(val);
        } else {
          failHere("index-set needs a list or object");
        }
        break;
      }
      case 37: { // LEN
        const obj = pop();
        if (isString(obj)) push(BigInt(chars(obj).length));
        else if (isArray(obj)) push(BigInt(obj.length));
        else if (isObject(obj)) push(BigInt(obj.size));
        else failHere("len needs a string, array, or object");
        break;
      }
      case 38: { // LOAD_GLOBAL
        const slot = readU16();
        const globalFrame = frames[0].slots;
        if (slot >= globalFrame.length) failHere("global slot does not exist");
        push(globalFrame[slot]);
        break;
      }
      case 39: { // STORE_GLOBAL
        const slot = readU16();
        const value = pop();
        const globalFrame = frames[0].slots;
        if (slot > globalFrame.length) failHere("global slots must be contiguous");
        if (slot === globalFrame.length) globalFrame.push(value);
        else globalFrame[slot] = value;
        break;
      }
      case 40: { // INPUT
        const prompt = text(pop());
        if (prompt !== "") process.stdout.write(prompt);
        const buf = Buffer.alloc(1);
        const chunks: Buffer[] = [];
        let eof = false;
        while (true) {
          const r = readSync(0, buf, 0, 1, null);
          if (r === 0) {
            eof = true;
            break;
          }
          if (buf[0] === 0x0a) break;
          chunks.push(Buffer.from(buf.subarray(0, r)));
        }
        if (eof && chunks.length === 0) {
          push(null);
          break;
        }
        let data = Buffer.concat(chunks).toString("utf8");
        if (data.endsWith("\r")) data = data.slice(0, -1);
        push(data);
        break;
      }
      default:
        failHere(`unknown opcode ${opcode}`);
    }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error("usage: bun fusion/js/fus1-vm.ts <file.fbc>");
    process.exit(2);
  }
  try {
    runBytecode(readFileSync(process.argv[2]));
  } catch (error) {
    console.error(
      "fus1-vm:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  }
}
