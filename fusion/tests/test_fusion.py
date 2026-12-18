from __future__ import annotations

import io
import unittest

from fusion import run_source
from fusion.errors import FusionRuntimeError, FusionSyntaxError
from fusion.lexer import normalize_digits


class FusionTest(unittest.TestCase):
    def run_code(self, source: str) -> str:
        output = io.StringIO()
        run_source(source, output=output)
        return output.getvalue()

    def test_both_syntaxes_and_comments(self) -> None:
        source = """
        # Python-style comment
        let x = 2
        x += 3 // JavaScript-style comment
        print(x)
        function add(a, b) { return a + b }
        print(add(4, 5), true and not false, true && !false)
        """
        self.assertEqual(
            self.run_code(source), "5\n9 true true\n"
        )

    def test_unicode_superscript_and_subscript_digits(self) -> None:
        self.assertEqual(self.run_code("print(⁰, ₀, ⁰₀¹, ² + ₃)\n"), "0 0 1 5\n")
        self.assertEqual(self.run_code("print(2.⁵, 1e⁵ == 100000.0, 0x²)\n"), "2.5 true 2\n")

    def test_unicode_digits_in_hex_prefix_and_conversions(self) -> None:
        source = (
            'print(⁰x¹, ₀x², 0X⁵, ⁰x⁹f, ₀X²A, int("⁰₀¹"), '
            'float("2.⁵"), float("1e⁵"))\n'
        )
        self.assertEqual(
            self.run_code(source), "1 2 5 159 42 1 2.5 100000.0\n"
        )

    def test_number_literal_edge_cases(self) -> None:
        source = "print(.⁵, 1e+⁵, 1e-², 1²₃.⁴)\n"
        self.assertEqual(self.run_code(source), "0.5 100000.0 0.01 123.4\n")

    def test_one_normalisation_accepts_only_the_documented_glyphs(self) -> None:
        self.assertEqual(normalize_digits("⁰₀¹2³.⁵"), "00123.5")
        for digit in ("١", "१", "１"):
            with self.subTest(digit=digit), self.assertRaises(ValueError):
                normalize_digits(digit)

    def test_other_unicode_decimal_digits_are_rejected(self) -> None:
        for source in (
            "print(١)\n",
            "print(१)\n",
            "print(１)\n",
        ):
            with self.subTest(source=source), self.assertRaises(FusionSyntaxError):
                run_source(source)
        for source, digit in (('print(int("١"))\n', "١"), ('print(float("٢.٥"))\n', "٢")):
            with self.subTest(source=source):
                with self.assertRaises(FusionRuntimeError) as context:
                    run_source(source)
                self.assertIn("unsupported digit", str(context.exception))
                self.assertIn(repr(digit), str(context.exception))

    def test_incomplete_glyph_hex_prefix_is_a_syntax_error(self) -> None:
        with self.assertRaises(FusionSyntaxError) as context:
            run_source("print(⁰x)\n")
        self.assertIn("hexadecimal", str(context.exception))

    def test_names_may_contain_unicode_digits_after_the_first_character(self) -> None:
        self.assertEqual(self.run_code("let x² = ⁵\nprint(x²)\n"), "5\n")

    def test_name_cannot_start_with_unicode_digit(self) -> None:
        for digit in ("²", "١", "१", "１"):
            with self.subTest(digit=digit), self.assertRaises(FusionSyntaxError):
                run_source(f"let {digit}x = 1\n")

    def test_names_cannot_contain_other_unicode_decimal_digits(self) -> None:
        for digit in ("١", "१", "１"):
            for source in (f"let x{digit} = 1\n", f"let obj = {{x{digit}: 1}}\n"):
                with self.subTest(source=source), self.assertRaises(FusionSyntaxError):
                    run_source(source)

    def test_if_elif_else(self) -> None:
        source = """
        let grade = 85
        if grade >= 90 { print("A") }
        elif grade >= 80 { print("B") }
        else { print("C") }
        """
        self.assertEqual(self.run_code(source), "B\n")

    def test_recursion_and_while(self) -> None:
        source = """
        def fib(n) {
          if n < 2 { return n }
          return fib(n - 1) + fib(n - 2)
        }
        let n = 0
        let total = 0
        while n < 6 {
          total += fib(n)
          n += 1
        }
        print(total)
        """
        self.assertEqual(self.run_code(source), "12\n")

    def test_closures_keep_their_environment(self) -> None:
        source = """
        fn make_counter() {
          let count = 0
          return fn() {
            count += 1
            return count
          }
        }
        let counter = make_counter()
        print(counter(), counter(), counter())
        """
        self.assertEqual(self.run_code(source), "1 2 3\n")

    def test_arrays_objects_and_assignment(self) -> None:
        source = """
        let items = [1, 2, 3]
        items[1] = 20
        append(items, 4)
        let user = { name: "Ada", scores: [7, 8] }
        user.scores[0] += 3
        user.name = upper(user.name)
        print(items, len(items), user.name, user.scores[0])
        """
        self.assertEqual(
            self.run_code(source), '[1, 20, 3, 4] 4 ADA 10\n'
        )

    def test_for_break_and_continue(self) -> None:
        source = """
        let total = 0
        for n in range(10) {
          if n == 3 { continue }
          if n == 6 { break }
          total += n
        }
        print(total)
        for key in {a: 1, b: 2} { print(key) }
        """
        self.assertEqual(self.run_code(source), "12\na\nb\n")

    def test_operators(self) -> None:
        source = """
        print(2 ** 3 ** 2, 17 % 5, 7 / 2)
        print("ab" + "cd", [1] + [2, 3])
        print(1 < 2, "a" < "b", null == nil, 1 != 2)
        """
        self.assertEqual(
            self.run_code(source),
            "512 2 3.5\nabcd [1, 2, 3]\ntrue true true true\n",
        )

    def test_standard_library(self) -> None:
        source = """
        let words = split("fusion is small", " ")
        print(join(words, "-"), len(words), upper(words[0]))
        print(sum(range(5)), min([4, 1, 9]), max(4, 1, 9), type({}))
        print(has({name: "Ada"}, "name"), keys({a: 1, b: 2}))
        """
        self.assertEqual(
            self.run_code(source),
            "fusion-is-small 3 FUSION\n10 1 9 object\ntrue [\"a\", \"b\"]\n",
        )

    def test_math_and_slice_builtins(self) -> None:
        source = (
            'print(sqrt(81), floor(3.9), ceil(3.1))\n'
            'print(slice([1, 2, 3, 4], 1, 3), slice("fusion", 0, 3))\n'
        )
        self.assertEqual(self.run_code(source), "9.0 3 4\n[2, 3] fus\n")

    def test_function_declarations_are_hoisted(self) -> None:
        self.assertEqual(self.run_code("print(later())\ndef later() { return 7 }"), "7\n")

    def test_named_function_expression_can_recurse(self) -> None:
        source = """
        let fact = fn compute(n) {
          if n < 2 { return 1 }
          return n * compute(n - 1)
        }
        print(fact(5))
        """
        self.assertEqual(self.run_code(source), "120\n")

    def test_invalid_exponentiation_is_a_runtime_error(self) -> None:
        for source in ("print(0 ** -1)\n", "print((-1) ** 0.5)\n"):
            with self.subTest(source=source):
                with self.assertRaises(FusionRuntimeError) as context:
                    run_source(source)
                self.assertIn("exponentiation", str(context.exception))

    def test_string_conversions_accept_documented_forms(self) -> None:
        source = (
            'print(int("+42"), int("-0"), int("-⁵"), int("0007"), int("⁰₀¹"))\n'
            'print(float("5"), float("+2.5"), float("-.⁵"), float(".⁵"))\n'
            'print(float("1e⁵"), float("2.⁵E-¹"), float("-⁵.²e+¹"))\n'
        )
        self.assertEqual(
            self.run_code(source),
            "42 0 -5 7 1\n5.0 2.5 -0.5 0.5\n100000.0 0.25 -52.0\n",
        )

    def test_string_conversions_reject_values_outside_the_grammar(self) -> None:
        rejected = (
            ('int("")', "expected optional sign"),
            ('int(" 5")', "expected optional sign"),
            ('int("5 ")', "expected optional sign"),
            ('int("1_000")', "expected optional sign"),
            ('int("2.5")', "expected optional sign"),
            ('int("0x10")', "expected optional sign"),
            ('float("nan")', "expected optional sign"),
            ('float("inf")', "expected optional sign"),
            ('float("-Infinity")', "expected optional sign"),
            ('float("1_0.5")', "expected optional sign"),
            ('float(" 2.5")', "expected optional sign"),
            ('float("2.5\\n")', "expected optional sign"),
            ('float("5.")', "expected optional sign"),
            ('float("1e309")', "not finite"),
        )
        for call, message in rejected:
            with self.subTest(call=call):
                with self.assertRaises(FusionRuntimeError) as context:
                    run_source(f"print({call})\n")
                self.assertIn(message, str(context.exception))

    def test_int_rejects_infinity(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source("print(int(1e309))\n")
        self.assertIn("cannot convert", str(context.exception))

    def test_float_rejects_overflow(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source("print(float(10 ** 400))\n")
        self.assertIn("cannot convert", str(context.exception))

    def test_numeric_overflow_is_a_runtime_error(self) -> None:
        for source in (
            "print(1.5 + 10 ** 400)\n",
            "print(range(10 ** 400))\n",
            "print(sum([1.5, 10 ** 400]))\n",
        ):
            with self.subTest(source=source):
                with self.assertRaises(FusionRuntimeError):
                    run_source(source)

    def test_has_uses_fusion_equality_and_rejects_bad_string_members(self) -> None:
        source = 'print(has([1], 1), has([1], true), has("abc", 1))\n'
        self.assertEqual(self.run_code(source), "true false false\n")

    def test_const_cannot_be_reassigned(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source("const x = 1\nx = 2\n")
        self.assertIn("constant", str(context.exception))

    def test_const_cannot_be_redeclared_with_let(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source("const x = 1\nlet x = 2\n")
        self.assertIn("redeclare constant", str(context.exception))

    def test_syntax_error_reports_line(self) -> None:
        with self.assertRaises(FusionSyntaxError) as context:
            run_source("let x = 1\nlet = 2\n")
        self.assertEqual(context.exception.line, 2)

    def test_undefined_variable_is_a_runtime_error(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source("print(missing)\n")
        self.assertIn("undefined variable", str(context.exception))

    def test_function_arity_is_checked(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source("def add(a, b) { return a + b }\nprint(add(1))\n")
        self.assertIn("expects 2", str(context.exception))

    def test_array_read_below_negative_length_raises(self) -> None:
        source = "let items = [1, 2, 3]\nprint(items[-4])\n"
        with self.assertRaises(FusionRuntimeError) as context:
            run_source(source)
        self.assertIn("outside a list", str(context.exception))

    def test_array_write_below_negative_length_raises(self) -> None:
        source = "let items = [1, 2, 3]\nitems[-4] = 0\n"
        with self.assertRaises(FusionRuntimeError) as context:
            run_source(source)
        self.assertIn("outside a list", str(context.exception))

    def test_string_read_below_negative_length_raises(self) -> None:
        source = 'print("abc"[-4])\n'
        with self.assertRaises(FusionRuntimeError) as context:
            run_source(source)
        self.assertIn("outside a string", str(context.exception))

    def test_string_write_below_negative_length_raises(self) -> None:
        source = 'let text = "abc"\ntext[-4] = "x"\n'
        with self.assertRaises(FusionRuntimeError) as context:
            run_source(source)
        self.assertIn("outside a string", str(context.exception))

    def test_negative_index_at_length_still_reads(self) -> None:
        source = 'let items = [1, 2, 3]\nprint(items[-3], items[-1], "abc"[-3])\n'
        self.assertEqual(self.run_code(source), "1 3 a\n")

    def test_positive_index_at_length_raises(self) -> None:
        for source, kind in (
            ("print([1, 2, 3][3])\n", "list"),
            ('print("abc"[3])\n', "string"),
        ):
            with self.subTest(kind=kind):
                with self.assertRaises(FusionRuntimeError) as context:
                    run_source(source)
                self.assertIn(f"outside a {kind}", str(context.exception))

    def test_compound_assignment_evaluates_its_index_once(self) -> None:
        source = """
        let items = [0, 10, 20]
        let position = 0
        def next() { position += 1; return position }
        items[next()] += 5
        print(items, position)
        """
        self.assertEqual(self.run_code(source), "[0, 15, 20] 1\n")

    def test_compound_assignment_evaluates_its_member_once(self) -> None:
        source = """
        let objects = [{ value: 1 }, { value: 2 }]
        let position = 0
        def next() { position += 1; return objects[position - 1] }
        next().value += 4
        print(objects, position)
        """
        self.assertEqual(
            self.run_code(source),
            '[{"value": 5}, {"value": 2}] 1\n',
        )

    def test_object_keys_must_be_hashable(self) -> None:
        for source in (
            "let obj = {a: 1}\nprint(obj[[1]])\n",
            "let obj = {a: 1}\nobj[[1]] = 2\n",
            "print(has({a: 1}, [1]))\n",
        ):
            with self.subTest(source=source):
                with self.assertRaises(FusionRuntimeError) as context:
                    run_source(source)
                self.assertIn("hashable", str(context.exception))

    def test_in_bounds_string_write_still_reports_immutability(self) -> None:
        with self.assertRaises(FusionRuntimeError) as context:
            run_source('let text = "abc"\ntext[0] = "x"\n')
        self.assertIn("immutable", str(context.exception))

    def test_break_cannot_escape_a_function_into_the_callers_loop(self) -> None:
        source = """
        def stop() { break }
        for n in range(3) {
          print("before")
          stop()
          print("after")
        }
        """
        with self.assertRaises(FusionRuntimeError) as context:
            run_source(source)
        self.assertIn("'break' outside a loop", str(context.exception))

    def test_continue_cannot_escape_a_function_into_the_callers_loop(self) -> None:
        source = """
        def skip() { continue }
        for n in range(3) {
          print("before")
          skip()
          print("after")
        }
        """
        with self.assertRaises(FusionRuntimeError) as context:
            run_source(source)
        self.assertIn("'continue' outside a loop", str(context.exception))


if __name__ == "__main__":
    unittest.main()
