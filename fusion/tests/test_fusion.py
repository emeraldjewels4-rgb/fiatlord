from __future__ import annotations

import io
import unittest
from pathlib import Path

from fusion import run_source
from fusion.ast_nodes import ArrayLiteral, Let, Literal, ObjectLiteral
from fusion.errors import FusionRuntimeError, FusionSyntaxError
from fusion.lexer import Lexer
from fusion.parser import Parser


class FusionTest(unittest.TestCase):
    def run_code(self, source: str) -> str:
        output = io.StringIO()
        run_source(source, output=output)
        return output.getvalue()

    def test_upgrade_policy_example_parses_without_running(self) -> None:
        """The planner's exported policy is data, so this test parses it only."""
        source = (Path(__file__).resolve().parents[1] / "examples" / "upgrade_policy.fusion").read_text(
            encoding="utf-8"
        )
        program = Parser(Lexer(source).tokenize()).parse()

        self.assertEqual(len(program.body), 1)
        statement = program.body[0]
        self.assertIsInstance(statement, Let)
        self.assertTrue(statement.const)
        self.assertEqual(statement.name, "upgrade_policy")
        self.assertIsInstance(statement.value, ObjectLiteral)
        self.assertEqual(
            [key for key, _ in statement.value.pairs],
            [
                "planner",
                "version",
                "height",
                "autoApply",
                "boundary",
                "activated",
                "ready",
                "pending",
                "blocked",
                "next",
                "note",
            ],
        )
        for _, value in statement.value.pairs:
            self.assertIsInstance(value, (Literal, ArrayLiteral, ObjectLiteral))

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
