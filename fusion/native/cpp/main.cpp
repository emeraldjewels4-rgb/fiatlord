#include <algorithm>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <iostream>
#include <limits>
#include <map>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace {

// FUS2 bytecode runner.  The wire format is documented in fusion/bytecode.py.
// Legacy FUS1 files are still accepted: they have no line table and their
// jump/call operands are absolute file offsets rather than code offsets.

using Value = std::variant<std::int32_t, std::string>;

enum Opcode : unsigned char {
    halt = 0, push_i32 = 1, add = 2, sub = 3, mul = 4,
    print = 5, load_u16 = 6, store_u16 = 7,
    jmp = 8, jz = 9, jnz = 10, eq = 11, ne = 12,
    lt = 13, le = 14, gt = 15, ge = 16, op_not = 17,
    dup = 18, pop_op = 19, call_op = 20, ret = 21,
    call_indirect = 22, push_str = 23, concat = 24,
    abs_op = 25, min_op = 26, max_op = 27,
};

constexpr std::size_t max_stack = 4096;
constexpr std::size_t max_frames = 256;
constexpr std::size_t max_slots = 65536;
constexpr std::size_t max_steps = 16000000;

bool valid_utf8(const unsigned char* data, std::size_t length) {
    std::size_t index = 0;
    while (index < length) {
        const unsigned char first = data[index];
        std::size_t extra = 0;
        std::uint32_t code = 0;
        if (first < 0x80) {
            ++index;
            continue;
        }
        if ((first & 0xE0) == 0xC0) {
            extra = 1;
            code = first & 0x1F;
        } else if ((first & 0xF0) == 0xE0) {
            extra = 2;
            code = first & 0x0F;
        } else if ((first & 0xF8) == 0xF0) {
            extra = 3;
            code = first & 0x07;
        } else {
            return false;
        }
        if (index + extra >= length) {
            return false;
        }
        for (std::size_t offset = 1; offset <= extra; ++offset) {
            const unsigned char next = data[index + offset];
            if ((next & 0xC0) != 0x80) {
                return false;
            }
            code = (code << 6) | (next & 0x3F);
        }
        if ((extra == 1 && code < 0x80) ||
            (extra == 2 && code < 0x800) ||
            (extra == 3 && code < 0x10000)) {
            return false;
        }
        if (code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) {
            return false;
        }
        index += extra + 1;
    }
    return true;
}

struct Frame {
    std::size_t pc = 0;
    std::vector<Value> slots;
};

std::uint32_t read_u16(const std::vector<unsigned char>& code, std::size_t& position) {
    if (position + 2 > code.size()) {
        throw std::runtime_error("truncated bytecode");
    }
    const auto value = static_cast<std::uint32_t>(code[position]) |
                       (static_cast<std::uint32_t>(code[position + 1]) << 8);
    position += 2;
    return value;
}

std::int32_t read_i32(const std::vector<unsigned char>& code, std::size_t& position) {
    if (position + 4 > code.size()) {
        throw std::runtime_error("truncated bytecode");
    }
    std::uint32_t bits = 0;
    for (unsigned index = 0; index < 4; ++index) {
        bits |= static_cast<std::uint32_t>(code[position + index]) << (8 * index);
    }
    position += 4;
    std::int32_t value;
    static_assert(sizeof value == sizeof bits);
    std::memcpy(&value, &bits, sizeof value);
    return value;
}

std::uint32_t read_u32(const std::vector<unsigned char>& data, std::size_t position) {
    if (position + 4 > data.size()) {
        throw std::runtime_error("truncated bytecode");
    }
    std::uint32_t value = 0;
    for (unsigned index = 0; index < 4; ++index) {
        value |= static_cast<std::uint32_t>(data[position + index]) << (8 * index);
    }
    return value;
}

bool is_int(const Value& value) {
    return std::holds_alternative<std::int32_t>(value);
}

std::int32_t as_int(const Value& value) {
    return std::get<std::int32_t>(value);
}

const std::string& as_string(const Value& value) {
    return std::get<std::string>(value);
}

bool truthy(const Value& value) {
    return is_int(value) ? as_int(value) != 0 : !as_string(value).empty();
}

std::string text(const Value& value) {
    return is_int(value) ? std::to_string(as_int(value)) : as_string(value);
}

const char* type_name(const Value& value) {
    return is_int(value) ? "int" : "string";
}

std::vector<unsigned char> read_file(const char* path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("cannot open bytecode file");
    }
    return std::vector<unsigned char>(
        std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>());
}

struct DecodedOp {
    std::size_t offset = 0;
    unsigned char opcode = 0;
    std::size_t size = 0;
    std::int32_t value = 0;
    std::uint16_t slot = 0;
    std::int64_t target = 0;
    bool has_target = false;
    int argc = 0;
};

struct FrameResult {
    std::vector<std::string> problems;
    std::set<std::size_t> visited;
};

struct ValidationResult {
    std::vector<std::string> problems;
    std::set<std::size_t> entries;
};

ValidationResult validation_failure(const std::string& message) {
    ValidationResult result;
    result.problems.push_back(message);
    return result;
}

bool function_entry_point(
    std::int64_t target,
    std::size_t code_length,
    std::size_t main_halt,
    std::int64_t first_entry,
    const std::set<std::size_t>& starts,
    const std::map<std::size_t, int>& previous) {
    if (target < 0 || target >= static_cast<std::int64_t>(code_length) ||
        target <= static_cast<std::int64_t>(main_halt) ||
        starts.find(static_cast<std::size_t>(target)) == starts.end()) {
        return false;
    }
    if (first_entry >= 0 && target == first_entry) return true;
    auto found = previous.find(static_cast<std::size_t>(target));
    return found != previous.end() && found->second == 21;
}

int prologue_slots(
    const std::vector<DecodedOp>& instructions,
    const std::map<std::size_t, std::size_t>& by_offset,
    std::size_t entry) {
    auto found = by_offset.find(entry);
    if (found == by_offset.end() || found->second + 1 >= instructions.size()) return -1;
    const DecodedOp& first = instructions[found->second];
    const DecodedOp& second = instructions[found->second + 1];
    if (first.opcode == 1 && first.value == 0 && second.opcode == 7 &&
        second.offset == first.offset + first.size) {
        return static_cast<int>(second.slot);
    }
    return -1;
}

int initial_slots_for_entry(
    const std::vector<DecodedOp>& instructions,
    const std::map<std::size_t, std::size_t>& by_offset,
    const std::set<std::size_t>& starts,
    std::size_t entry) {
    int prologue = prologue_slots(instructions, by_offset, entry);
    if (prologue >= 0) return prologue;
    std::set<std::size_t> seen;
    std::vector<std::size_t> queue{entry};
    int highest = -1;
    while (!queue.empty()) {
        std::size_t offset = queue.back();
        queue.pop_back();
        if (seen.count(offset)) continue;
        auto found = by_offset.find(offset);
        if (found == by_offset.end()) continue;
        const DecodedOp& instruction = instructions[found->second];
        seen.insert(offset);
        if (instruction.opcode == 6 || instruction.opcode == 7) {
            highest = std::max(highest, static_cast<int>(instruction.slot));
        }
        if (instruction.opcode == 0 || instruction.opcode == 21) continue;
        if (instruction.has_target && instruction.target >= 0 &&
            starts.count(static_cast<std::size_t>(instruction.target))) {
            queue.push_back(static_cast<std::size_t>(instruction.target));
        }
        std::size_t next = instruction.offset + instruction.size;
        if (starts.count(next)) queue.push_back(next);
    }
    return highest + 1;
}

FrameResult analyze_frame(
    const std::vector<DecodedOp>& instructions,
    const std::map<std::size_t, std::size_t>& by_offset,
    const std::set<std::size_t>& starts,
    const std::map<std::size_t, int>& previous,
    std::size_t code_length,
    std::size_t entry,
    int initial_slots,
    bool is_main,
    std::size_t main_halt,
    std::int64_t first_entry,
    bool legacy) {
    FrameResult result;
    std::map<std::size_t, std::pair<int, int>> states;
    states[entry] = {0, initial_slots};
    std::vector<std::size_t> queue{entry};
    auto add_problem = [&](const std::string& message) {
        if (std::find(result.problems.begin(), result.problems.end(), message) ==
            result.problems.end()) {
            result.problems.push_back(message);
        }
    };
    auto enqueue = [&](std::int64_t target_value, std::pair<int, int> state,
                       const std::string& source) {
        if (target_value < 0 || target_value >= static_cast<std::int64_t>(code_length)) {
            add_problem(source + " target is outside the bytecode");
            return;
        }
        std::size_t target = static_cast<std::size_t>(target_value);
        if (!starts.count(target)) {
            add_problem(source + " target is not an instruction boundary");
            return;
        }
        if (is_main) {
            if (target > main_halt) {
                add_problem(source + " crosses a function boundary");
                return;
            }
        } else if (target <= main_halt) {
            add_problem(source + " crosses a function boundary");
            return;
        }
        auto old = states.find(target);
        if (old == states.end()) {
            states[target] = state;
            queue.push_back(target);
            return;
        }
        if (old->second.first != state.first) {
            add_problem("stack depth mismatch at code offset " + std::to_string(target));
        } else if (old->second.second != state.second) {
            add_problem("slot count mismatch at code offset " + std::to_string(target));
        }
    };
    auto need = [&](int depth, int count) {
        if (depth < count) {
            add_problem("stack underflow");
            return false;
        }
        return true;
    };

    while (!queue.empty() && result.problems.empty()) {
        std::size_t offset = queue.back();
        queue.pop_back();
        auto found = by_offset.find(offset);
        if (found == by_offset.end()) {
            add_problem("invalid instruction offset");
            continue;
        }
        const DecodedOp& instruction = instructions[found->second];
        auto state = states[offset];
        int depth = state.first;
        int slot_count = state.second;
        int next_depth = depth;
        int next_slots = slot_count;
        unsigned char opcode = instruction.opcode;

        if (opcode == 0) {
            if (!is_main) add_problem("HALT inside a function");
            else if (!legacy && offset != main_halt) add_problem("HALT inside a function");
            else if (depth != 0) add_problem("nonempty stack at HALT");
            continue;
        }
        if (opcode == 21) {
            if (is_main) add_problem("RET outside a function");
            else if (depth != 1) add_problem("RET needs exactly one return value");
            continue;
        }
        if (opcode == 1 || opcode == 23) {
            next_depth = depth + 1;
            if (next_depth > static_cast<int>(max_stack)) {
                add_problem("stack overflow");
                continue;
            }
        } else if (opcode == 6) {
            if (static_cast<int>(instruction.slot) >= slot_count) {
                add_problem("slot does not exist");
                continue;
            }
            next_depth = depth + 1;
            if (next_depth > static_cast<int>(max_stack)) {
                add_problem("stack overflow");
                continue;
            }
        } else if (opcode == 7) {
            if (!need(depth, 1)) continue;
            int slot = static_cast<int>(instruction.slot);
            if (slot > slot_count) {
                add_problem("slots must be contiguous");
                continue;
            }
            if (slot == slot_count) {
                if (slot_count >= static_cast<int>(max_slots)) {
                    add_problem("too many slots");
                    continue;
                }
                next_slots = slot_count + 1;
            }
            next_depth = depth - 1;
        } else if (opcode == 8 || opcode == 9 || opcode == 10) {
            if (opcode == 9 || opcode == 10) {
                if (!need(depth, 1)) continue;
                next_depth = depth - 1;
            }
            if (!instruction.has_target) {
                add_problem("invalid jump target");
                continue;
            }
            enqueue(instruction.target, {next_depth, next_slots}, "jump");
            if (opcode != 8) {
                enqueue(static_cast<std::int64_t>(offset + instruction.size),
                        {next_depth, next_slots}, "control flow");
            }
            continue;
        } else if (opcode == 2 || opcode == 3 || opcode == 4 || opcode == 11 ||
                   opcode == 12 || opcode == 13 || opcode == 14 || opcode == 15 ||
                   opcode == 16 || opcode == 26 || opcode == 27 || opcode == 24) {
            if (!need(depth, 2)) continue;
            next_depth = depth - 1;
        } else if (opcode == 17 || opcode == 25) {
            if (!need(depth, 1)) continue;
        } else if (opcode == 18) {
            if (!need(depth, 1)) continue;
            next_depth = depth + 1;
            if (next_depth > static_cast<int>(max_stack)) {
                add_problem("stack overflow");
                continue;
            }
        } else if (opcode == 19 || opcode == 5) {
            if (!need(depth, 1)) continue;
            next_depth = depth - 1;
        } else if (opcode == 20) {
            if (!instruction.has_target ||
                !function_entry_point(instruction.target, code_length, main_halt,
                                      first_entry, starts, previous)) {
                add_problem("CALL at " + std::to_string(offset) + " targets " +
                            (instruction.has_target ? std::to_string(instruction.target) : "null") +
                            ", which is not a function entry");
                continue;
            }
            if (!need(depth, instruction.argc)) continue;
            next_depth = depth - instruction.argc + 1;
            if (next_depth > static_cast<int>(max_stack)) {
                add_problem("stack overflow");
                continue;
            }
        } else if (opcode == 22) {
            if (!need(depth, instruction.argc + 1)) continue;
            next_depth = depth - instruction.argc;
        } else {
            add_problem("unknown opcode " + std::to_string(opcode));
            continue;
        }

        if (next_depth < 0 || next_depth > static_cast<int>(max_stack)) {
            add_problem(next_depth < 0 ? "stack underflow" : "stack overflow");
            continue;
        }
        if (next_slots < 0 || next_slots > static_cast<int>(max_slots)) {
            add_problem("too many slots");
            continue;
        }
        std::size_t fallthrough = offset + instruction.size;
        if (fallthrough >= code_length) {
            add_problem(is_main ? "missing HALT" : "function does not return");
            continue;
        }
        enqueue(static_cast<std::int64_t>(fallthrough), {next_depth, next_slots},
                "control flow");
    }
    result.visited = std::set<std::size_t>();
    for (const auto& state : states) result.visited.insert(state.first);
    return result;
}

ValidationResult verify_bytecode(const std::vector<unsigned char>& data) {
    if (data.size() < 4) return validation_failure("truncated bytecode");
    std::string_view magic(reinterpret_cast<const char*>(data.data()), 4);
    const bool legacy = magic == "FUS1";
    const bool modern = magic == "FUS2";
    if (!legacy && !modern) return validation_failure("invalid FUS2 header");

    std::size_t code_start = 4;
    std::int64_t jump_base = 4;
    std::vector<std::pair<std::uint32_t, std::uint32_t>> lines;
    if (modern) {
        if (data.size() < 9) return validation_failure("truncated bytecode");
        if (data[4] != 1) {
            return validation_failure("unsupported FUS2 version " +
                                      std::to_string(static_cast<int>(data[4])));
        }
        std::uint32_t count = read_u32(data, 5);
        std::uint64_t start = 9ULL + static_cast<std::uint64_t>(count) * 8ULL;
        if (start > data.size()) return validation_failure("truncated line table");
        code_start = static_cast<std::size_t>(start);
        for (std::uint32_t index = 0; index < count; ++index) {
            lines.emplace_back(read_u32(data, 9 + index * 8), read_u32(data, 13 + index * 8));
        }
        jump_base = 0;
    }
    std::vector<unsigned char> code(data.begin() + static_cast<std::ptrdiff_t>(code_start),
                                    data.end());
    const std::size_t code_length = code.size();
    if (code_length == 0) return validation_failure("empty code section");

    std::vector<DecodedOp> instructions;
    std::size_t position = 0;
    while (position < code_length) {
        DecodedOp instruction;
        instruction.offset = position;
        unsigned char opcode = code[position++];
        instruction.opcode = opcode;
        if (opcode == 1) {
            try {
                instruction.value = read_i32(code, position);
            } catch (const std::exception& error) {
                return validation_failure(error.what());
            }
        } else if (opcode == 8 || opcode == 9 || opcode == 10) {
            try {
                std::int32_t value = read_i32(code, position);
                instruction.target = static_cast<std::int64_t>(value) - jump_base;
                instruction.has_target = true;
            } catch (const std::exception& error) {
                return validation_failure(error.what());
            }
        } else if (opcode == 20) {
            try {
                std::int32_t value = read_i32(code, position);
                instruction.target = static_cast<std::int64_t>(value) - jump_base;
                instruction.has_target = true;
            } catch (const std::exception& error) {
                return validation_failure(error.what());
            }
            if (position >= code_length) return validation_failure("truncated bytecode");
            instruction.argc = code[position++];
        } else if (opcode == 22) {
            if (position >= code_length) return validation_failure("truncated bytecode");
            instruction.argc = code[position++];
        } else if (opcode == 6 || opcode == 7) {
            try {
                instruction.slot = static_cast<std::uint16_t>(read_u16(code, position));
            } catch (const std::exception& error) {
                return validation_failure(error.what());
            }
        } else if (opcode == 23) {
            try {
                std::uint32_t length = read_u16(code, position);
                if (position + length > code_length) {
                    return validation_failure("truncated string literal");
                }
                if (!valid_utf8(code.data() + position, length)) {
                    return validation_failure("string literal is not valid UTF-8");
                }
                position += length;
            } catch (const std::exception& error) {
                return validation_failure(error.what());
            }
        } else if (opcode > 27) {
            return validation_failure("unknown opcode " + std::to_string(opcode) +
                                      " at code offset " + std::to_string(instruction.offset));
        }
        instruction.size = position - instruction.offset;
        instructions.push_back(instruction);
    }

    std::vector<std::string> problems;
    std::set<std::size_t> starts;
    std::map<std::size_t, std::size_t> by_offset;
    std::map<std::size_t, int> previous;
    for (std::size_t index = 0; index < instructions.size(); ++index) {
        starts.insert(instructions[index].offset);
        by_offset[instructions[index].offset] = index;
        if (index > 0 &&
            instructions[index - 1].offset + instructions[index - 1].size ==
                instructions[index].offset) {
            previous[instructions[index].offset] = instructions[index - 1].opcode;
        }
    }
    auto mnemonic = [](unsigned char opcode) -> const char* {
        if (opcode == 8) return "JMP";
        if (opcode == 9) return "JZ";
        if (opcode == 10) return "JNZ";
        return "CALL";
    };
    for (const DecodedOp& instruction : instructions) {
        if (!instruction.has_target) continue;
        const char* label = (instruction.opcode >= 8 && instruction.opcode <= 10)
            ? "jump target" : "call target";
        std::string base = std::string(mnemonic(instruction.opcode)) + " at " +
            std::to_string(instruction.offset) + " has " + label + " " +
            std::to_string(instruction.target) + ", ";
        if (instruction.target < 0 ||
            instruction.target >= static_cast<std::int64_t>(code_length)) {
            problems.push_back(base + "outside the code section");
        } else if (!starts.count(static_cast<std::size_t>(instruction.target))) {
            problems.push_back(base + "which is not an instruction boundary");
        }
    }
    if (code.back() != 0 && code.back() != 21) {
        problems.push_back("code does not end with HALT or RET");
    }
    std::vector<const DecodedOp*> halts;
    for (const DecodedOp& instruction : instructions) {
        if (instruction.opcode == 0) halts.push_back(&instruction);
    }
    if (legacy) {
        if (halts.empty()) problems.push_back("code section has no HALT");
        else if (halts.back()->offset != code_length - 1) {
            problems.push_back("trailing bytes after HALT");
        }
    } else if (halts.empty()) {
        problems.push_back("code section has no HALT");
    } else if (halts.size() != 1) {
        problems.push_back("code section must have one HALT");
    }
    std::int64_t last_offset = -1;
    for (const auto& line : lines) {
        if (static_cast<std::int64_t>(line.first) < last_offset) {
            problems.push_back("line table is not sorted");
        }
        last_offset = line.first;
        if (line.first > code_length) {
            problems.push_back("line table points past the code section");
        } else if (line.first < code_length && !starts.count(line.first)) {
            problems.push_back("line table offset " + std::to_string(line.first) +
                               " is not an instruction boundary");
        }
    }
    if (!problems.empty()) return {problems, {}};

    std::size_t main_halt = legacy ? code_length - 1 : halts[0]->offset;
    std::int64_t first_entry = legacy ? -1 :
        (main_halt + 1 < code_length ? static_cast<std::int64_t>(main_halt + 1) : -1);
    std::map<std::size_t, std::set<int>> direct_argcs;
    for (const DecodedOp& instruction : instructions) {
        if (instruction.opcode != 20) continue;
        if (!instruction.has_target ||
            !function_entry_point(instruction.target, code_length, main_halt,
                                  first_entry, starts, previous)) {
            problems.push_back("CALL at " + std::to_string(instruction.offset) + " targets " +
                               (instruction.has_target ? std::to_string(instruction.target) : "null") +
                               ", which is not a function entry");
            continue;
        }
        direct_argcs[static_cast<std::size_t>(instruction.target)].insert(instruction.argc);
        int prologue = prologue_slots(instructions, by_offset,
                                      static_cast<std::size_t>(instruction.target));
        if (prologue >= 0 && instruction.argc != prologue) {
            problems.push_back(
                "CALL at " + std::to_string(instruction.offset) + " passes " +
                std::to_string(instruction.argc) + " argument(s), but function entry " +
                std::to_string(instruction.target) + " expects " + std::to_string(prologue));
        }
    }
    for (const auto& entry : direct_argcs) {
        if (entry.second.size() > 1) {
            problems.push_back("conflicting argument counts at function entry " +
                               std::to_string(entry.first));
        }
    }
    if (!problems.empty()) return {problems, {}};

    FrameResult main = analyze_frame(instructions, by_offset, starts, previous,
                                     code_length, 0, 0, true, main_halt, first_entry,
                                     legacy);
    if (!main.problems.empty()) return {main.problems, {}};

    std::map<std::size_t, int> hard_entries;
    if (first_entry >= 0) hard_entries[static_cast<std::size_t>(first_entry)] = -1;
    for (const auto& entry : direct_argcs) {
        hard_entries[entry.first] = *entry.second.begin();
    }
    for (auto& entry : hard_entries) {
        if (entry.second < 0) {
            entry.second = initial_slots_for_entry(instructions, by_offset, starts, entry.first);
        }
    }

    std::set<std::size_t> candidates;
    for (const DecodedOp& instruction : instructions) {
        if (instruction.opcode != 1 || instruction.value >= 0) continue;
        std::int64_t target = -static_cast<std::int64_t>(instruction.value) - 1;
        if (target < 0) continue;
        std::size_t offset = static_cast<std::size_t>(target);
        if (hard_entries.count(offset) || main.visited.count(offset)) continue;
        if (function_entry_point(target, code_length, main_halt, first_entry,
                                 starts, previous)) {
            candidates.insert(offset);
        }
    }

    std::set<std::size_t> accepted;
    for (const auto& entry : hard_entries) accepted.insert(entry.first);
    std::set<std::size_t> covered = main.visited;
    auto intersects = [](const std::set<std::size_t>& left,
                         const std::set<std::size_t>& right) {
        for (std::size_t value : left) {
            if (right.count(value)) return true;
        }
        return false;
    };
    for (const auto& entry : hard_entries) {
        if (covered.count(entry.first)) {
            problems.push_back("function entry " + std::to_string(entry.first) +
                               " overlaps another frame");
            continue;
        }
        FrameResult frame = analyze_frame(instructions, by_offset, starts, previous,
                                          code_length, entry.first, entry.second, false,
                                          main_halt, first_entry, legacy);
        if (!frame.problems.empty()) {
            problems.insert(problems.end(), frame.problems.begin(), frame.problems.end());
            continue;
        }
        if (intersects(frame.visited, covered)) {
            problems.push_back("function entry " + std::to_string(entry.first) +
                               " overlaps another frame");
            continue;
        }
        covered.insert(frame.visited.begin(), frame.visited.end());
    }
    for (std::size_t entry : candidates) {
        if (accepted.count(entry)) continue;
        int initial = initial_slots_for_entry(instructions, by_offset, starts, entry);
        FrameResult frame = analyze_frame(instructions, by_offset, starts, previous,
                                          code_length, entry, initial, false,
                                          main_halt, first_entry, legacy);
        if (!frame.problems.empty()) continue;
        if (covered.count(entry) || intersects(frame.visited, covered)) continue;
        accepted.insert(entry);
        covered.insert(frame.visited.begin(), frame.visited.end());
    }
    return {problems, accepted};
}

void run(const std::vector<unsigned char>& data) {
    ValidationResult validation = verify_bytecode(data);
    if (!validation.problems.empty()) {
        throw std::runtime_error(validation.problems.front());
    }
    const std::set<std::size_t>& entries = validation.entries;

    if (data.size() < 4) {
        throw std::runtime_error("truncated bytecode");
    }
    const bool legacy =
        std::string_view(reinterpret_cast<const char*>(data.data()), 4) == "FUS1";
    const bool modern =
        std::string_view(reinterpret_cast<const char*>(data.data()), 4) == "FUS2";
    if (!legacy && !modern) {
        throw std::runtime_error("invalid FUS2 header");
    }

    std::size_t code_start = 4;
    std::int32_t jump_base = 4;
    std::vector<std::uint32_t> line_offsets;
    std::vector<std::uint32_t> line_values;

    if (modern) {
        if (data.size() < 9) {
            throw std::runtime_error("truncated bytecode");
        }
        if (data[4] != 1) {
            throw std::runtime_error("unsupported FUS2 version");
        }
        const auto count = read_u32(data, 5);
        code_start = 9 + static_cast<std::size_t>(count) * 8;
        if (code_start > data.size()) {
            throw std::runtime_error("truncated line table");
        }
        for (std::uint32_t index = 0; index < count; ++index) {
            line_offsets.push_back(read_u32(data, 9 + index * 8));
            line_values.push_back(read_u32(data, 13 + index * 8));
        }
        jump_base = 0;
    }

    const std::vector<unsigned char> code(data.begin() + static_cast<std::ptrdiff_t>(code_start),
                                          data.end());
    std::size_t position = 0;
    std::size_t current = 0;
    std::size_t steps = 0;
    std::vector<Value> stack;
    std::vector<Frame> frames(1);

    const auto line_for = [&](std::size_t offset) -> std::int64_t {
        std::int64_t found = -1;
        for (std::size_t index = 0; index < line_offsets.size(); ++index) {
            if (line_offsets[index] > offset) {
                break;
            }
            found = static_cast<std::int64_t>(line_values[index]);
        }
        return found;
    };

    const auto fail = [&](const std::string& message) {
        const auto line = line_for(current);
        if (line < 0) {
            throw std::runtime_error(message);
        }
        throw std::runtime_error("line " + std::to_string(line) + ": " + message);
    };

    const auto pop = [&]() -> Value {
        if (stack.empty()) {
            fail("stack underflow");
        }
        Value value = std::move(stack.back());
        stack.pop_back();
        return value;
    };

    const auto push = [&](Value value) {
        if (stack.size() >= max_stack) {
            fail("stack overflow");
        }
        stack.push_back(std::move(value));
    };

    const auto checked = [&](std::int64_t value) -> std::int32_t {
        if (value < std::numeric_limits<std::int32_t>::min() ||
            value > std::numeric_limits<std::int32_t>::max()) {
            fail("signed int32 overflow");
        }
        return static_cast<std::int32_t>(value);
    };

    const auto slots = [&]() -> std::vector<Value>& {
        return frames.back().slots;
    };

    const auto call = [&](std::int32_t target, std::uint8_t argc) {
        if (target < 0 || static_cast<std::size_t>(target) >= code.size()) {
            fail("call target is outside the bytecode");
        }
        if (!entries.count(static_cast<std::size_t>(target))) {
            fail("call target is not a function entry");
        }
        if (frames.size() >= max_frames) {
            fail("call stack overflow");
        }
        std::vector<Value> args;
        args.reserve(argc);
        for (std::uint8_t index = 0; index < argc; ++index) {
            args.push_back(pop());
        }
        std::reverse(args.begin(), args.end());
        frames.back().pc = position;
        Frame frame;
        frame.pc = static_cast<std::size_t>(target);
        frame.slots = std::move(args);
        frames.push_back(std::move(frame));
        position = static_cast<std::size_t>(target);
    };

    for (;;) {
        if (++steps > max_steps) {
            fail("instruction limit exceeded");
        }
        if (position >= code.size()) {
            fail("missing HALT");
        }
        current = position;
        const unsigned opcode = code[position++];

        switch (opcode) {
        case halt:
            if (frames.size() != 1) fail("HALT inside a function");
            // FUS2 appends function chunks after the main chunk, so bytes after
            // HALT are expected there.  Legacy FUS1 has no functions.
            if (legacy && position != code.size()) fail("trailing bytes after HALT");
            if (!stack.empty()) fail("nonempty stack at HALT");
            return;
        case push_i32:
            push(read_i32(code, position));
            break;
        case add: {
            const Value right = pop();
            const Value left = pop();
            if (is_int(left) && is_int(right)) {
                push(checked(static_cast<std::int64_t>(as_int(left)) + as_int(right)));
            } else if (!is_int(left) && !is_int(right)) {
                push(as_string(left) + as_string(right));
            } else {
                fail(std::string("cannot add ") + type_name(left) + " and " + type_name(right));
            }
            break;
        }
        case sub: {
            const Value right = pop();
            const Value left = pop();
            if (!is_int(left) || !is_int(right)) fail("'-' needs two integers");
            push(checked(static_cast<std::int64_t>(as_int(left)) - as_int(right)));
            break;
        }
        case mul: {
            const Value right = pop();
            const Value left = pop();
            if (!is_int(left) || !is_int(right)) fail("'*' needs two integers");
            push(checked(static_cast<std::int64_t>(as_int(left)) * as_int(right)));
            break;
        }
        case print:
            std::cout << text(pop()) << '\n';
            break;
        case load_u16: {
            const auto slot = read_u16(code, position);
            auto& current_slots = slots();
            if (slot >= current_slots.size()) fail("slot does not exist");
            push(current_slots[slot]);
            break;
        }
        case store_u16: {
            // Append the next slot, or update a re-declared loop body slot.
            const auto slot = read_u16(code, position);
            auto& current_slots = slots();
            if (slot > current_slots.size()) fail("slots must be contiguous");
            Value value = pop();
            if (slot == current_slots.size()) {
                if (current_slots.size() >= max_slots) fail("too many slots");
                current_slots.push_back(std::move(value));
            } else {
                current_slots[slot] = std::move(value);
            }
            break;
        }
        case jmp:
        case jz:
        case jnz: {
            const auto target = read_i32(code, position) - jump_base;
            if (target < 0 || static_cast<std::size_t>(target) >= code.size()) {
                fail("jump target is outside the bytecode");
            }
            const bool take =
                opcode == jmp ||
                (opcode == jz && !truthy(pop())) ||
                (opcode == jnz && truthy(pop()));
            if (take) position = static_cast<std::size_t>(target);
            break;
        }
        case eq:
        case ne:
        case lt:
        case le:
        case gt:
        case ge: {
            const Value right = pop();
            const Value left = pop();
            bool result = false;
            if (opcode == eq) {
                result = left == right;
            } else if (opcode == ne) {
                result = !(left == right);
            } else {
                if (is_int(left) != is_int(right)) {
                    fail(std::string("cannot compare ") + type_name(left) + " and " + type_name(right));
                }
                if (is_int(left)) {
                    const auto a = as_int(left);
                    const auto b = as_int(right);
                    result = opcode == lt ? a < b :
                             opcode == le ? a <= b :
                             opcode == gt ? a > b : a >= b;
                } else {
                    const auto& a = as_string(left);
                    const auto& b = as_string(right);
                    result = opcode == lt ? a < b :
                             opcode == le ? a <= b :
                             opcode == gt ? a > b : a >= b;
                }
            }
            push(result ? 1 : 0);
            break;
        }
        case op_not:
            push(truthy(pop()) ? 0 : 1);
            break;
        case dup:
            if (stack.empty()) fail("stack underflow");
            push(stack.back());
            break;
        case pop_op:
            pop();
            break;
        case call_op: {
            const auto target = read_i32(code, position);
            if (position >= code.size()) fail("truncated bytecode");
            const auto argc = code[position++];
            call(target, argc);
            break;
        }
        case ret: {
            const Value value = pop();
            if (frames.size() == 1) fail("RET outside a function");
            frames.pop_back();
            position = frames.back().pc;
            push(value);
            break;
        }
        case call_indirect: {
            if (position >= code.size()) fail("truncated bytecode");
            const auto argc = code[position++];
            const Value target = pop();
            if (!is_int(target) || as_int(target) >= 0) {
                fail("call target must be a function reference");
            }
            const auto offset = -static_cast<std::int64_t>(as_int(target)) - 1;
            call(static_cast<std::int32_t>(offset), argc);
            break;
        }
        case push_str: {
            const auto length = read_u16(code, position);
            if (position + length > code.size()) fail("truncated string literal");
            const auto* bytes = code.data() + position;
            if (!valid_utf8(bytes, length)) fail("string literal is not valid UTF-8");
            push(std::string(reinterpret_cast<const char*>(bytes), length));
            position += length;
            break;
        }
        case concat: {
            const Value right = pop();
            const Value left = pop();
            push(text(left) + text(right));
            break;
        }
        case abs_op: {
            const Value value = pop();
            if (!is_int(value)) fail("abs needs an integer");
            const auto number = as_int(value);
            if (number == std::numeric_limits<std::int32_t>::min()) {
                fail("signed int32 overflow");
            }
            push(number < 0 ? -number : number);
            break;
        }
        case min_op:
        case max_op: {
            const Value right = pop();
            const Value left = pop();
            if (!is_int(left) || !is_int(right)) {
                fail(opcode == min_op ? "min needs two integers" : "max needs two integers");
            }
            const auto a = as_int(left);
            const auto b = as_int(right);
            push(opcode == min_op ? (a <= b ? a : b) : (a >= b ? a : b));
            break;
        }
        default:
            fail("unknown opcode");
        }
    }
}

} // namespace

int main(int argc, char* argv[]) {
    if (argc != 2) {
        std::cerr << "usage: fusion-bytecode <file>\n";
        return 2;
    }
    try {
        run(read_file(argv[1]));
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "fusion-bytecode: " << error.what() << '\n';
        return 1;
    }
}
