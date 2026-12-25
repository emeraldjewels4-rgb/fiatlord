#include <algorithm>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <iostream>
#include <limits>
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

void run(const std::vector<unsigned char>& data) {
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
