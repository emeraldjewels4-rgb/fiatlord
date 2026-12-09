import { readFileSync } from "node:fs";

const I32_MIN = -(1n << 31n);
const I32_MAX = (1n << 31n) - 1n;
const MAX_STACK = 4096;
const MAX_FRAMES = 256;
const MAX_SLOTS = 65536;
const MAX_STEPS = 16_000_000;

type Value = bigint | string;

interface Frame {
  pc: number;
  slots: Value[];
}

function fail(message: string): never {
  throw new Error(message);
}

const isInt = (value: Value): value is bigint => typeof value === "bigint";
const truthy = (value: Value): boolean =>
  isInt(value) ? value !== 0n : value.length > 0;
const text = (value: Value): string =>
  isInt(value) ? value.toString() : value;
const typeName = (value: Value): string => (isInt(value) ? "int" : "string");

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
        // FUS2 appends function chunks after the main chunk, so bytes after
        // HALT are expected there.  Legacy FUS1 has no functions.
        if (legacy && position !== code.length) failHere("trailing bytes after HALT");
        if (stack.length !== 0) failHere("nonempty stack at HALT");
        return;
      case 1: // PUSH_I32
        push(readI32());
        break;
      case 2: { // ADD
        const right = pop();
        const left = pop();
        if (isInt(left) && isInt(right)) push(checked(left + right));
        else if (!isInt(left) && !isInt(right)) push(left + right);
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
        // Append the next slot, or update a re-declared loop body slot.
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
        if (target < 0 || target >= code.length) {
          failHere("jump target is outside the bytecode");
        }
        const take =
          opcode === 8 ||
          (opcode === 9 && !truthy(pop())) ||
          (opcode === 10 && truthy(pop()));
        if (take) position = target;
        break;
      }
      case 11: // EQ
      case 12: // NE
      case 13: // LT
      case 14: // LE
      case 15: // GT
      case 16: { // GE
        const right = pop();
        const left = pop();
        let result: boolean;
        if (opcode === 11) result = left === right;
        else if (opcode === 12) result = left !== right;
        else {
          if (typeof left !== typeof right) {
            failHere(`cannot compare ${typeName(left)} and ${typeName(right)}`);
          }
          if (isInt(left) && isInt(right)) {
            result =
              opcode === 13 ? left < right :
              opcode === 14 ? left <= right :
              opcode === 15 ? left > right : left >= right;
          } else {
            const a = left as string;
            const b = right as string;
            result =
              opcode === 13 ? a < b :
              opcode === 14 ? a <= b :
              opcode === 15 ? a > b : a >= b;
          }
        }
        push(result ? 1n : 0n);
        break;
      }
      case 17: // NOT
        push(truthy(pop()) ? 0n : 1n);
        break;
      case 18: // DUP
        if (stack.length === 0) failHere("stack underflow");
        push(stack[stack.length - 1]);
        break;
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
        if (!isInt(target) || target >= 0n) {
          failHere("call target must be a function reference");
        }
        call(Number(-target - 1n), argc);
        break;
      }
      case 23: { // PUSH_STR
        const length = readU16();
        if (position + length > code.length) failHere("truncated string literal");
        try {
          push(new TextDecoder("utf-8", { fatal: true }).decode(
            code.subarray(position, position + length),
          ));
        } catch {
          failHere("string literal is not valid UTF-8");
        }
        position += length;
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
