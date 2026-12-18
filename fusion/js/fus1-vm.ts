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

interface DecodedInstruction {
  offset: number;
  opcode: number;
  size: number;
  operands: Array<number | string>;
  target: number | null;
  argc: number | null;
}

interface ValidationResult {
  problems: string[];
  entries: Set<number>;
}

const JUMP_OPCODES = new Set([8, 9, 10]);

function previousOpcodes(instructions: DecodedInstruction[]): Map<number, number> {
  const previous = new Map<number, number>();
  for (let index = 1; index < instructions.length; index += 1) {
    const prior = instructions[index - 1];
    const current = instructions[index];
    if (prior.offset + prior.size === current.offset) {
      previous.set(current.offset, prior.opcode);
    }
  }
  return previous;
}

function functionEntryPoint(
  target: number,
  mainHalt: number,
  firstEntry: number | null,
  starts: Set<number>,
  previous: Map<number, number>,
): boolean {
  if (target <= mainHalt || !starts.has(target)) return false;
  if (firstEntry !== null && target === firstEntry) return true;
  return previous.get(target) === 21;
}

function prologueSlots(instructions: DecodedInstruction[], entry: number): number | null {
  const index = instructions.findIndex((instruction) => instruction.offset === entry);
  if (index < 0 || index + 1 >= instructions.length) return null;
  const first = instructions[index];
  const second = instructions[index + 1];
  if (
    first.opcode === 1 &&
    first.operands.length === 1 &&
    first.operands[0] === 0 &&
    second.opcode === 7 &&
    second.offset === first.offset + first.size
  ) {
    return Number(second.operands[0]);
  }
  return null;
}

function initialSlotsForEntry(instructions: DecodedInstruction[], entry: number): number {
  const prologue = prologueSlots(instructions, entry);
  if (prologue !== null) return prologue;
  const starts = new Set(instructions.map((instruction) => instruction.offset));
  const byOffset = new Map(instructions.map((instruction) => [instruction.offset, instruction]));
  const seen = new Set<number>();
  const queue = [entry];
  let highest = -1;
  while (queue.length > 0) {
    const offset = queue.pop()!;
    if (seen.has(offset)) continue;
    const instruction = byOffset.get(offset);
    if (instruction === undefined) continue;
    seen.add(offset);
    if (instruction.opcode === 6 || instruction.opcode === 7) {
      highest = Math.max(highest, Number(instruction.operands[0]));
    }
    if (instruction.opcode === 0 || instruction.opcode === 21) continue;
    if (instruction.target !== null && starts.has(instruction.target)) {
      queue.push(instruction.target);
    }
    const next = instruction.offset + instruction.size;
    if (starts.has(next)) queue.push(next);
  }
  return highest + 1;
}

function analyzeFrame(
  instructions: DecodedInstruction[],
  codeLength: number,
  entry: number,
  initialSlots: number,
  isMain: boolean,
  mainHalt: number,
  firstEntry: number | null,
  previous: Map<number, number>,
  legacy: boolean,
): { problems: string[]; visited: Set<number> } {
  const starts = new Set(instructions.map((instruction) => instruction.offset));
  const byOffset = new Map(instructions.map((instruction) => [instruction.offset, instruction]));
  const problems: string[] = [];
  const states = new Map<number, [number, number]>();
  states.set(entry, [0, initialSlots]);
  const queue = [entry];

  const addProblem = (message: string): void => {
    if (!problems.includes(message)) problems.push(message);
  };
  const enqueue = (target: number, state: [number, number], source: string): void => {
    if (target < 0 || target >= codeLength) {
      addProblem(`${source} target is outside the bytecode`);
      return;
    }
    if (!starts.has(target)) {
      addProblem(`${source} target is not an instruction boundary`);
      return;
    }
    if (isMain) {
      if (target > mainHalt) {
        addProblem(`${source} crosses a function boundary`);
        return;
      }
    } else if (target <= mainHalt) {
      addProblem(`${source} crosses a function boundary`);
      return;
    }
    const old = states.get(target);
    if (old === undefined) {
      states.set(target, state);
      queue.push(target);
      return;
    }
    if (old[0] !== state[0]) {
      addProblem(`stack depth mismatch at code offset ${target}`);
    } else if (old[1] !== state[1]) {
      addProblem(`slot count mismatch at code offset ${target}`);
    }
  };
  const need = (depth: number, count: number): boolean => {
    if (depth < count) {
      addProblem("stack underflow");
      return false;
    }
    return true;
  };

  while (queue.length > 0 && problems.length === 0) {
    const offset = queue.pop()!;
    const instruction = byOffset.get(offset)!;
    const [depth, slotCount] = states.get(offset)!;
    const opcode = instruction.opcode;
    let nextDepth = depth;
    let nextSlots = slotCount;

    if (opcode === 0) {
      if (!isMain) addProblem("HALT inside a function");
      else if (!legacy && offset !== mainHalt) addProblem("HALT inside a function");
      else if (depth !== 0) addProblem("nonempty stack at HALT");
      continue;
    }
    if (opcode === 21) {
      if (isMain) addProblem("RET outside a function");
      else if (depth !== 1) addProblem("RET needs exactly one return value");
      continue;
    }
    if (opcode === 1 || opcode === 23) {
      nextDepth = depth + 1;
      if (nextDepth > MAX_STACK) {
        addProblem("stack overflow");
        continue;
      }
    } else if (opcode === 6) {
      const slot = Number(instruction.operands[0]);
      if (slot >= slotCount) {
        addProblem("slot does not exist");
        continue;
      }
      nextDepth = depth + 1;
      if (nextDepth > MAX_STACK) {
        addProblem("stack overflow");
        continue;
      }
    } else if (opcode === 7) {
      if (!need(depth, 1)) continue;
      const slot = Number(instruction.operands[0]);
      if (slot > slotCount) {
        addProblem("slots must be contiguous");
        continue;
      }
      if (slot === slotCount) {
        if (slotCount >= MAX_SLOTS) {
          addProblem("too many slots");
          continue;
        }
        nextSlots = slotCount + 1;
      }
      nextDepth = depth - 1;
    } else if (opcode === 8 || opcode === 9 || opcode === 10) {
      if (opcode === 9 || opcode === 10) {
        if (!need(depth, 1)) continue;
        nextDepth = depth - 1;
      }
      if (instruction.target === null) {
        addProblem("invalid jump target");
        continue;
      }
      enqueue(instruction.target, [nextDepth, nextSlots], "jump");
      if (opcode !== 8) {
        const fallthrough = offset + instruction.size;
        enqueue(fallthrough, [nextDepth, nextSlots], "control flow");
      }
      continue;
    } else if ([2, 3, 4, 11, 12, 13, 14, 15, 16, 26, 27, 24].includes(opcode)) {
      if (!need(depth, 2)) continue;
      nextDepth = depth - 1;
    } else if (opcode === 17 || opcode === 25) {
      if (!need(depth, 1)) continue;
    } else if (opcode === 18) {
      if (!need(depth, 1)) continue;
      nextDepth = depth + 1;
      if (nextDepth > MAX_STACK) {
        addProblem("stack overflow");
        continue;
      }
    } else if (opcode === 19 || opcode === 5) {
      if (!need(depth, 1)) continue;
      nextDepth = depth - 1;
    } else if (opcode === 20) {
      const target = instruction.target;
      const argc = instruction.argc ?? 0;
      if (
        target === null ||
        !functionEntryPoint(target, mainHalt, firstEntry, starts, previous)
      ) {
        addProblem(`CALL at ${offset} targets ${target}, which is not a function entry`);
        continue;
      }
      if (!need(depth, argc)) continue;
      nextDepth = depth - argc + 1;
      if (nextDepth > MAX_STACK) {
        addProblem("stack overflow");
        continue;
      }
    } else if (opcode === 22) {
      const argc = instruction.argc ?? 0;
      if (!need(depth, argc + 1)) continue;
      nextDepth = depth - argc;
    } else {
      addProblem(`unknown opcode ${opcode}`);
      continue;
    }

    if (nextDepth < 0 || nextDepth > MAX_STACK) {
      addProblem(nextDepth < 0 ? "stack underflow" : "stack overflow");
      continue;
    }
    if (nextSlots < 0 || nextSlots > MAX_SLOTS) {
      addProblem("too many slots");
      continue;
    }
    const fallthrough = offset + instruction.size;
    if (fallthrough >= codeLength) {
      addProblem(isMain ? "missing HALT" : "function does not return");
      continue;
    }
    enqueue(fallthrough, [nextDepth, nextSlots], "control flow");
  }
  return { problems, visited: new Set(states.keys()) };
}

function verifyBytecode(input: Buffer): ValidationResult {
  const fail = (message: string): ValidationResult => ({ problems: [message], entries: new Set() });
  if (input.length < 4) return fail("truncated bytecode");
  const magic = input.subarray(0, 4).toString();
  const legacy = magic === "FUS1";
  const modern = magic === "FUS2";
  if (!legacy && !modern) return fail("invalid FUS2 header");

  let codeStart = 4;
  let jumpBase = 4;
  const lines: Array<[number, number]> = [];
  if (modern) {
    if (input.length < 9) return fail("truncated bytecode");
    if (input[4] !== 1) return fail(`unsupported FUS2 version ${input[4]}`);
    const count = input.readUInt32LE(5);
    codeStart = 9 + count * 8;
    if (codeStart > input.length) return fail("truncated line table");
    for (let index = 0; index < count; index += 1) {
      lines.push([input.readUInt32LE(9 + index * 8), input.readUInt32LE(13 + index * 8)]);
    }
    jumpBase = 0;
  }

  const code = input.subarray(codeStart);
  if (code.length === 0) return fail("empty code section");
  const instructions: DecodedInstruction[] = [];
  let position = 0;
  while (position < code.length) {
    const offset = position;
    const opcode = code[position];
    position += 1;
    let operands: Array<number | string> = [];
    let target: number | null = null;
    let argc: number | null = null;
    const readU16 = (): number => {
      if (position + 2 > code.length) throw new Error("truncated bytecode");
      const value = code.readUInt16LE(position);
      position += 2;
      return value;
    };
    const readI32 = (): number => {
      if (position + 4 > code.length) throw new Error("truncated bytecode");
      const value = code.readInt32LE(position);
      position += 4;
      return value;
    };
    try {
      if (opcode === 1) {
        operands = [readI32()];
      } else if (JUMP_OPCODES.has(opcode)) {
        const value = readI32();
        target = value - jumpBase;
        operands = [target];
      } else if (opcode === 20) {
        const value = readI32();
        target = value - jumpBase;
        if (position >= code.length) throw new Error("truncated bytecode");
        argc = code[position];
        position += 1;
        operands = [target, argc];
      } else if (opcode === 22) {
        if (position >= code.length) throw new Error("truncated bytecode");
        argc = code[position];
        position += 1;
        operands = [argc];
      } else if (opcode === 6 || opcode === 7) {
        operands = [readU16()];
      } else if (opcode === 23) {
        const length = readU16();
        if (position + length > code.length) throw new Error("truncated string literal");
        const text = code.subarray(position, position + length);
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(text);
        } catch {
          throw new Error("string literal is not valid UTF-8");
        }
        operands = ["<string>"];
        position += length;
      } else if (opcode > 27) {
        throw new Error(`unknown opcode ${opcode} at code offset ${offset}`);
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    instructions.push({ offset, opcode, size: position - offset, operands, target, argc });
  }

  const problems: string[] = [];
  const starts = new Set(instructions.map((instruction) => instruction.offset));
  for (const instruction of instructions) {
    if (instruction.target === null) continue;
    const target = instruction.target;
    const label = JUMP_OPCODES.has(instruction.opcode) ? "jump target" : "call target";
    if (target < 0 || target >= code.length) {
      problems.push(
        `${instruction.opcode === 8 ? "JMP" : instruction.opcode === 9 ? "JZ" : instruction.opcode === 10 ? "JNZ" : "CALL"} at ${instruction.offset} has ${label} ${target}, outside the code section`,
      );
    } else if (!starts.has(target)) {
      problems.push(
        `${instruction.opcode === 8 ? "JMP" : instruction.opcode === 9 ? "JZ" : instruction.opcode === 10 ? "JNZ" : "CALL"} at ${instruction.offset} has ${label} ${target}, which is not an instruction boundary`,
      );
    }
  }
  if (code[code.length - 1] !== 0 && code[code.length - 1] !== 21) {
    problems.push("code does not end with HALT or RET");
  }
  const halts = instructions.filter((instruction) => instruction.opcode === 0);
  if (legacy) {
    if (halts.length === 0) problems.push("code section has no HALT");
    else if (halts[halts.length - 1].offset !== code.length - 1) {
      problems.push("trailing bytes after HALT");
    }
  } else if (halts.length === 0) {
    problems.push("code section has no HALT");
  } else if (halts.length !== 1) {
    problems.push("code section must have one HALT");
  }
  let lastOffset = -1;
  for (const [offset] of lines) {
    if (offset < lastOffset) problems.push("line table is not sorted");
    lastOffset = offset;
    if (offset > code.length) problems.push("line table points past the code section");
    else if (offset < code.length && !starts.has(offset)) {
      problems.push(`line table offset ${offset} is not an instruction boundary`);
    }
  }
  if (problems.length > 0) return { problems, entries: new Set() };

  const mainHalt = legacy ? code.length - 1 : halts[0].offset;
  const firstEntry = legacy ? null : mainHalt + 1 < code.length ? mainHalt + 1 : null;
  const previous = previousOpcodes(instructions);
  const directArgcs = new Map<number, Set<number>>();
  for (const instruction of instructions) {
    if (instruction.opcode !== 20) continue;
    const target = instruction.target;
    const argc = instruction.argc ?? 0;
    if (target === null || !functionEntryPoint(target, mainHalt, firstEntry, starts, previous)) {
      problems.push(`CALL at ${instruction.offset} targets ${target}, which is not a function entry`);
      continue;
    }
    const set = directArgcs.get(target) ?? new Set<number>();
    set.add(argc);
    directArgcs.set(target, set);
    const prologue = prologueSlots(instructions, target);
    if (prologue !== null && argc !== prologue) {
      problems.push(
        `CALL at ${instruction.offset} passes ${argc} argument(s), but function entry ${target} expects ${prologue}`,
      );
    }
  }
  for (const [target, argcs] of directArgcs) {
    if (argcs.size > 1) problems.push(`conflicting argument counts at function entry ${target}`);
  }
  if (problems.length > 0) return { problems, entries: new Set() };

  const main = analyzeFrame(
    instructions,
    code.length,
    0,
    0,
    true,
    mainHalt,
    firstEntry,
    previous,
    legacy,
  );
  if (main.problems.length > 0) return { problems: main.problems, entries: new Set() };
  const mainVisited = main.visited;

  const hardEntries = new Map<number, number | null>();
  if (firstEntry !== null) hardEntries.set(firstEntry, null);
  for (const [target, argcs] of directArgcs) {
    hardEntries.set(target, [...argcs][0]);
  }
  for (const entry of [...hardEntries.keys()].sort((a, b) => a - b)) {
    if (hardEntries.get(entry) === null) {
      hardEntries.set(entry, initialSlotsForEntry(instructions, entry));
    }
  }

  const candidates = new Set<number>();
  for (const instruction of instructions) {
    if (instruction.opcode !== 1) continue;
    const value = Number(instruction.operands[0]);
    if (value >= 0) continue;
    const target = -value - 1;
    if (
      !hardEntries.has(target) &&
      !mainVisited.has(target) &&
      functionEntryPoint(target, mainHalt, firstEntry, starts, previous)
    ) {
      candidates.add(target);
    }
  }

  const accepted = new Set(hardEntries.keys());
  const covered = new Set(mainVisited);
  const intersects = (a: Set<number>, b: Set<number>): boolean => {
    for (const value of a) if (b.has(value)) return true;
    return false;
  };
  for (const entry of [...hardEntries.keys()].sort((a, b) => a - b)) {
    const initial = hardEntries.get(entry)!;
    if (covered.has(entry)) {
      problems.push(`function entry ${entry} overlaps another frame`);
      continue;
    }
    const frame = analyzeFrame(
      instructions,
      code.length,
      entry,
      initial,
      false,
      mainHalt,
      firstEntry,
      previous,
      legacy,
    );
    if (frame.problems.length > 0) {
      problems.push(...frame.problems);
      continue;
    }
    if (intersects(frame.visited, covered)) {
      problems.push(`function entry ${entry} overlaps another frame`);
      continue;
    }
    for (const value of frame.visited) covered.add(value);
  }
  for (const entry of [...candidates].filter((value) => !accepted.has(value)).sort((a, b) => a - b)) {
    const initial = initialSlotsForEntry(instructions, entry);
    const frame = analyzeFrame(
      instructions,
      code.length,
      entry,
      initial,
      false,
      mainHalt,
      firstEntry,
      previous,
      legacy,
    );
    if (frame.problems.length > 0) continue;
    if (covered.has(entry) || intersects(frame.visited, covered)) continue;
    accepted.add(entry);
    for (const value of frame.visited) covered.add(value);
  }
  return { problems, entries: accepted };
}

export function runBytecode(bytes: Uint8Array): void {
  const input = Buffer.from(bytes);
  const validation = verifyBytecode(input);
  if (validation.problems.length > 0) fail(validation.problems[0]);
  const entries = validation.entries;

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
    if (!entries.has(target)) failHere("call target is not a function entry");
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
