#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <iostream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace {

// FUS2 bytecode runner.  The wire format is documented in fusion/bytecode.py.
// Legacy FUS1 files are still accepted: they have no line table and their
// jump/call operands are absolute file offsets rather than code offsets.

struct Value;

using IntValue = std::int32_t;
using StrValue = std::string;
using ListValue = std::shared_ptr<std::vector<Value>>;
using DictValue = std::shared_ptr<std::vector<std::pair<std::string, Value>>>;
using NullValue = std::monostate;

struct Value {
    std::variant<IntValue, StrValue, ListValue, DictValue, NullValue> data;
    Value() : data(IntValue(0)) {}
    Value(std::int32_t v) : data(v) {}
    Value(const std::string& v) : data(v) {}
    Value(std::string&& v) : data(std::move(v)) {}
    Value(ListValue v) : data(std::move(v)) {}
    Value(DictValue v) : data(std::move(v)) {}
    Value(NullValue v) : data(v) {}
};

enum Opcode : unsigned char {
    halt = 0, push_i32 = 1, add = 2, sub = 3, mul = 4,
    print = 5, load_u16 = 6, store_u16 = 7,
    jmp = 8, jz = 9, jnz = 10, eq = 11, ne = 12,
    lt = 13, le = 14, gt = 15, ge = 16, op_not = 17,
    dup = 18, pop_op = 19, call_op = 20, ret = 21,
    call_indirect = 22, push_str = 23, concat = 24,
    abs_op = 25, min_op = 26, max_op = 27,
    str_len = 28, str_at = 29, str_slice = 30,
    int_to_str = 31, str_to_int = 32,
    new_array = 33, new_object = 34, index_get = 35,
    index_set = 36, len_op = 37,
    load_global = 38, store_global = 39,
    input_op = 40, push_null = 41,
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
    return std::holds_alternative<IntValue>(value.data);
}

bool is_string(const Value& value) {
    return std::holds_alternative<StrValue>(value.data);
}

bool is_list(const Value& value) {
    return std::holds_alternative<ListValue>(value.data);
}

bool is_dict(const Value& value) {
    return std::holds_alternative<DictValue>(value.data);
}

bool is_null(const Value& value) {
    return std::holds_alternative<NullValue>(value.data);
}

std::int32_t as_int(const Value& value) {
    return std::get<IntValue>(value.data);
}

const std::string& as_string(const Value& value) {
    return std::get<StrValue>(value.data);
}

ListValue as_list(const Value& value) {
    return std::get<ListValue>(value.data);
}

DictValue as_dict(const Value& value) {
    return std::get<DictValue>(value.data);
}

bool truthy(const Value& value) {
    if (is_null(value)) return false;
    if (is_int(value)) return as_int(value) != 0;
    if (is_string(value)) return !as_string(value).empty();
    if (is_list(value)) return !as_list(value)->empty();
    if (is_dict(value)) return !as_dict(value)->empty();
    return false;
}

std::string text(const Value& value) {
    if (is_null(value)) return "null";
    if (is_int(value)) return std::to_string(as_int(value));
    if (is_string(value)) return as_string(value);
    if (is_list(value)) {
        std::string result = "[";
        auto& vec = *as_list(value);
        for (std::size_t i = 0; i < vec.size(); ++i) {
            if (i > 0) result += ", ";
            result += text(vec[i]);
        }
        result += "]";
        return result;
    }
    if (is_dict(value)) {
        std::string result = "{";
        auto& m = *as_dict(value);
        bool first = true;
        for (const auto& [k, v] : m) {
            if (!first) result += ", ";
            first = false;
            result += std::string(1, char(34)) + k + std::string(1, char(34)) + ": " + text(v);
        }
        result += "}";
        return result;
    }
    return "";
}

const char* type_name(const Value& value) {
    if (is_null(value)) return "null";
    if (is_int(value)) return "int";
    if (is_string(value)) return "string";
    if (is_list(value)) return "array";
    if (is_dict(value)) return "object";
    return "unknown";
}

std::vector<std::string> utf8_chars(const std::string& value) {
    std::vector<std::string> chars;
    std::size_t index = 0;
    while (index < value.size()) {
        const unsigned char first = static_cast<unsigned char>(value[index]);
        std::size_t length = 1;
        if ((first & 0xE0) == 0xC0) length = 2;
        else if ((first & 0xF0) == 0xE0) length = 3;
        else if ((first & 0xF8) == 0xF0) length = 4;
        if (index + length > value.size()) length = 1;
        chars.push_back(value.substr(index, length));
        index += length;
    }
    return chars;
}

std::string normalize_digits_utf8(const std::string& value) {
    std::string out;
    for (const auto& ch : utf8_chars(value)) {
        if (ch.size() == 1) {
            out += ch;
            continue;
        }
        const unsigned char first = static_cast<unsigned char>(ch[0]);
        std::uint32_t code = 0;
        if ((first & 0xE0) == 0xC0) code = first & 0x1F;
        else if ((first & 0xF0) == 0xE0) code = first & 0x0F;
        else if ((first & 0xF8) == 0xF0) code = first & 0x07;
        for (std::size_t i = 1; i < ch.size(); ++i) {
            code = (code << 6) | (static_cast<unsigned char>(ch[i]) & 0x3F);
        }
        if (code == 0x2070) out += '0';
        else if (code == 0x00B9) out += '1';
        else if (code == 0x00B2) out += '2';
        else if (code == 0x00B3) out += '3';
        else if (code >= 0x2074 && code <= 0x2079) out += static_cast<char>('4' + (code - 0x2074));
        else if (code >= 0x2080 && code <= 0x2089) out += static_cast<char>('0' + (code - 0x2080));
        else out += '\x01';
    }
    return out;
}

bool parse_integer_text(const std::string& raw, std::int32_t& out) {
    const std::string s = normalize_digits_utf8(raw);
    std::size_t start = 0;
    std::size_t end = s.size();
    while (start < end && std::isspace(static_cast<unsigned char>(s[start]))) ++start;
    while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) --end;
    if (start == end) return false;
    bool neg = false;
    if (s[start] == '+' || s[start] == '-') {
        neg = s[start] == '-';
        ++start;
    }
    if (start == end) return false;
    std::int64_t value = 0;
    for (std::size_t i = start; i < end; ++i) {
        if (s[i] < '0' || s[i] > '9') return false;
        value = value * 10 + (s[i] - '0');
        if (value > 2147483648LL) return false;
    }
    if (neg) value = -value;
    if (value < std::numeric_limits<std::int32_t>::min() ||
        value > std::numeric_limits<std::int32_t>::max()) {
        return false;
    }
    out = static_cast<std::int32_t>(value);
    return true;
}

bool deep_equal(const Value& a, const Value& b) {
    if (is_null(a) && is_null(b)) return true;
    if (is_int(a) && is_int(b)) return as_int(a) == as_int(b);
    if (is_string(a) && is_string(b)) return as_string(a) == as_string(b);
    if (is_list(a) && is_list(b)) {
        auto& va = *as_list(a);
        auto& vb = *as_list(b);
        if (va.size() != vb.size()) return false;
        for (std::size_t i = 0; i < va.size(); ++i) {
            if (!deep_equal(va[i], vb[i])) return false;
        }
        return true;
    }
    if (is_dict(a) && is_dict(b)) {
        auto& ma = *as_dict(a);
        auto& mb = *as_dict(b);
        if (ma.size() != mb.size()) return false;
        for (const auto& [k, v] : ma) {
            bool found = false;
            for (const auto& [k2, v2] : mb) {
                if (k == k2) {
                    if (!deep_equal(v, v2)) return false;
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

std::size_t instruction_size(const std::vector<unsigned char>& code, std::size_t position) {
    const std::size_t start = position;
    const unsigned char opcode = code[position++];
    const auto require = [&](std::size_t count) {
        if (position + count > code.size()) {
            throw std::runtime_error("truncated bytecode");
        }
    };
    switch (opcode) {
    case push_i32:
    case jmp:
    case jz:
    case jnz:
        require(4);
        position += 4;
        break;
    case call_op:
        require(5);
        position += 5;
        break;
    case call_indirect:
        require(1);
        position += 1;
        break;
    case load_u16:
    case store_u16:
    case new_array:
    case new_object:
    case load_global:
    case store_global:
        require(2);
        position += 2;
        break;
    case push_str: {
        require(2);
        const std::size_t length = static_cast<std::size_t>(code[position]) |
                                   (static_cast<std::size_t>(code[position + 1]) << 8);
        position += 2;
        if (position + length > code.size()) {
            throw std::runtime_error("truncated string literal");
        }
        if (!valid_utf8(code.data() + position, length)) {
            throw std::runtime_error("string literal is not valid UTF-8");
        }
        position += length;
        break;
    }
    case halt:
    case add:
    case sub:
    case mul:
    case print:
    case eq:
    case ne:
    case lt:
    case le:
    case gt:
    case ge:
    case op_not:
    case dup:
    case pop_op:
    case ret:
    case concat:
    case abs_op:
    case min_op:
    case max_op:
    case str_len:
    case str_at:
    case str_slice:
    case int_to_str:
    case str_to_int:
    case index_get:
    case index_set:
    case len_op:
    case input_op:
    case push_null:
        break;
    default:
        throw std::runtime_error("unknown opcode " + std::to_string(static_cast<int>(opcode)) +
                                 " at code offset " + std::to_string(start));
    }
    return position;
}

void validate_code(const std::vector<unsigned char>& code) {
    std::size_t position = 0;
    while (position < code.size()) {
        position = instruction_size(code, position);
    }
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
    validate_code(code);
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
            if (legacy && position != code.size()) fail("trailing bytes after HALT");
            if (!stack.empty()) fail("nonempty stack at HALT");
            return;
        case push_i32:
            push(read_i32(code, position));
            break;
        case push_null:
            push(Value(NullValue{}));
            break;
        case add: {
            const Value right = pop();
            const Value left = pop();
            if (is_int(left) && is_int(right)) {
                push(checked(static_cast<std::int64_t>(as_int(left)) + as_int(right)));
            } else if (is_string(left) && is_string(right)) {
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
        case ne: {
            const Value right = pop();
            const Value left = pop();
            const bool result = deep_equal(left, right);
            push(result == (opcode == eq) ? 1 : 0);
            break;
        }
        case lt:
        case le:
        case gt:
        case ge: {
            const Value right = pop();
            const Value left = pop();
            bool result = false;
            if (is_int(left) && is_int(right)) {
                const auto a = as_int(left);
                const auto b = as_int(right);
                result = opcode == lt ? a < b :
                         opcode == le ? a <= b :
                         opcode == gt ? a > b : a >= b;
            } else if (is_string(left) && is_string(right)) {
                const auto& a = as_string(left);
                const auto& b = as_string(right);
                result = opcode == lt ? a < b :
                         opcode == le ? a <= b :
                         opcode == gt ? a > b : a >= b;
            } else {
                fail(std::string("cannot compare ") + type_name(left) + " and " + type_name(right));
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
            const auto target = read_i32(code, position) - jump_base;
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
            if (offset < 0 || static_cast<std::size_t>(offset) >= code.size()) {
                fail("call target is outside the bytecode");
            }
            call(static_cast<std::int32_t>(offset), argc);
            break;
        }
        case push_str: {
            const auto length = read_u16(code, position);
            if (position + length > code.size()) fail("truncated string");
            std::string value(reinterpret_cast<const char*>(code.data() + position), length);
            if (!valid_utf8(reinterpret_cast<const unsigned char*>(value.data()), value.size())) {
                fail("string literal is not valid UTF-8");
            }
            position += length;
            push(value);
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
            const std::int64_t v = as_int(value);
            const std::int64_t a = v < 0 ? -v : v;
            push(checked(a));
            break;
        }
        case min_op:
        case max_op: {
            const Value right = pop();
            const Value left = pop();
            if (!is_int(left) || !is_int(right)) fail(min_op == opcode ? "min needs two integers" : "max needs two integers");
            push(opcode == min_op ? (as_int(left) <= as_int(right) ? as_int(left) : as_int(right)) :
                                     (as_int(left) >= as_int(right) ? as_int(left) : as_int(right)));
            break;
        }
        case str_len: {
            const Value value = pop();
            if (!is_string(value)) fail("len needs a string");
            push(static_cast<std::int32_t>(utf8_chars(as_string(value)).size()));
            break;
        }
        case str_at: {
            const Value index = pop();
            const Value value = pop();
            if (!is_int(index) || !is_string(value)) fail("index needs an integer and a string");
            const auto chars = utf8_chars(as_string(value));
            const auto i = as_int(index);
            if (i < 0 || i >= static_cast<std::int32_t>(chars.size())) fail("index out of range");
            push(chars[static_cast<std::size_t>(i)]);
            break;
        }
        case str_slice: {
            const Value end = pop();
            const Value start = pop();
            const Value value = pop();
            if (!is_int(start) || !is_int(end) || !is_string(value)) fail("slice needs two integers and a string");
            const auto chars = utf8_chars(as_string(value));
            const auto a = as_int(start);
            const auto b = as_int(end);
            if (a < 0 || b > static_cast<std::int32_t>(chars.size()) || a > b) fail("slice out of range");
            std::string result;
            for (std::int32_t i = a; i < b; ++i) result += chars[static_cast<std::size_t>(i)];
            push(result);
            break;
        }
        case int_to_str: {
            const Value value = pop();
            if (!is_int(value)) fail("str needs an integer");
            push(std::to_string(as_int(value)));
            break;
        }
        case str_to_int: {
            const Value value = pop();
            if (!is_string(value)) fail("int needs a string");
            std::int32_t parsed = 0;
            if (!parse_integer_text(as_string(value), parsed)) fail("invalid integer");
            push(parsed);
            break;
        }
        case new_array: {
            const auto count = read_u16(code, position);
            std::vector<Value> items;
            items.reserve(count);
            for (std::uint16_t i = 0; i < count; ++i) {
                items.push_back(pop());
            }
            std::reverse(items.begin(), items.end());
            push(ListValue(std::make_shared<std::vector<Value>>(std::move(items))));
            break;
        }
        case new_object: {
            const auto count = read_u16(code, position);
            auto pairs = std::make_shared<std::vector<std::pair<std::string, Value>>>();
            std::vector<std::pair<std::string, Value>> tmp;
            for (std::uint16_t i = 0; i < count; ++i) {
                Value val = pop();
                Value key = pop();
                if (!is_string(key)) fail("object key must be a string");
                tmp.push_back({as_string(key), std::move(val)});
            }
            std::reverse(tmp.begin(), tmp.end());
            for (auto& p : tmp) {
                bool found = false;
                for (auto& existing : *pairs) {
                    if (existing.first == p.first) {
                        existing.second = std::move(p.second);
                        found = true;
                        break;
                    }
                }
                if (!found) pairs->push_back(std::move(p));
            }

            push(DictValue(pairs));
            break;
        }
        case index_get: {
            Value key = pop();
            Value obj = pop();
            if (is_string(obj)) {
                const auto chars = utf8_chars(as_string(obj));
                if (!is_int(key) || as_int(key) < 0 || as_int(key) >= static_cast<std::int32_t>(chars.size())) {
                    fail("string index needs integer in range");
                }
                push(chars[static_cast<std::size_t>(as_int(key))]);
            } else if (is_list(obj)) {
                auto& vec = *as_list(obj);
                if (!is_int(key) || as_int(key) < 0 || as_int(key) >= static_cast<std::int32_t>(vec.size())) {
                    fail("array index needs integer in range");
                }
                push(vec[static_cast<std::size_t>(as_int(key))]);
            } else if (is_dict(obj)) {
                auto& m = *as_dict(obj);
                if (!is_string(key)) fail("object key must be a string");
                bool found = false;
                for (const auto& [k, v] : m) {
                    if (k == as_string(key)) {
                        push(v);
                        found = true;
                        break;
                    }
                }
                if (!found) fail("key not found in object");
            } else {
                fail("index-get needs a string, array, or object");
            }
            break;
        }
        case index_set: {
            Value val = pop();
            Value key = pop();
            Value obj = pop();
            if (is_string(obj)) {
                fail("cannot set index on a string (immutable)");
            } else if (is_list(obj)) {
                auto& vec = *as_list(obj);
                if (!is_int(key) || as_int(key) < 0 || as_int(key) >= static_cast<std::int32_t>(vec.size())) {
                    fail("array index needs integer in range");
                }
                vec[static_cast<std::size_t>(as_int(key))] = val;
                push(val);
            } else if (is_dict(obj)) {
                if (!is_string(key)) fail("object key must be a string");
                auto& m = *as_dict(obj);
                bool found = false;
                for (auto& [k, v] : m) {
                    if (k == as_string(key)) {
                        v = val;
                        found = true;
                        break;
                    }
                }
                if (!found) m.push_back({as_string(key), val});
                push(val);
            } else {
                fail("index-set needs a list or object");
            }
            break;
        }
        case len_op: {
            Value obj = pop();
            if (is_string(obj)) {
                push(static_cast<std::int32_t>(utf8_chars(as_string(obj)).size()));
            } else if (is_list(obj)) {
                push(static_cast<std::int32_t>(as_list(obj)->size()));
            } else if (is_dict(obj)) {
                push(static_cast<std::int32_t>(as_dict(obj)->size()));
            } else {
                fail("len needs a string, array, or object");
            }
            break;
        }
        case load_global: {
            const auto slot = read_u16(code, position);
            auto& global_slots = frames[0].slots;
            if (slot >= global_slots.size()) fail("global slot does not exist");
            push(global_slots[slot]);
            break;
        }
        case store_global: {
            const auto slot = read_u16(code, position);
            auto& global_slots = frames[0].slots;
            Value value = pop();
            if (slot > global_slots.size()) fail("global slots must be contiguous");
            if (slot == global_slots.size()) {
                global_slots.push_back(std::move(value));
            } else {
                global_slots[slot] = std::move(value);
            }
            break;
        }
        case input_op: {
            std::string prompt = text(pop());
            if (!prompt.empty()) {
                std::cout << prompt;
                std::cout.flush();
            }
            std::string line;
            if (!std::getline(std::cin, line)) {
                push(Value(NullValue{}));
                break;
            }
            if (!line.empty() && line.back() == '\r') {
                line.pop_back();
            }
            push(Value(line));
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
