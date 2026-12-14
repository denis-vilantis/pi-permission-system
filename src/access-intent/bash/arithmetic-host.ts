import type { TSNode } from "./parser";

/**
 * Named node types a literal arithmetic expression is built from.
 *
 * Everything else — a variable, an expansion, a substitution, a subscript, an
 * operator node the grammar adds later — makes the expression's value depend on
 * data, and arithmetic evaluation re-parses that data as shell. `x='a[$(rm y)]'`
 * then `echo $((x))` runs `rm y`, so a unit holding an arithmetic expression of
 * anything but literals is an execution host the walk cannot see into.
 *
 * A whitelist, not a blacklist: an unrecognized node type must fail closed.
 */
const LITERAL_ARITHMETIC_NODE_TYPES = new Set([
  "number",
  "binary_expression",
  "unary_expression",
  "ternary_expression",
  "parenthesized_expression",
]);

/**
 * `test_operator` tokens whose `[[ … ]]` comparison evaluates both operands
 * arithmetically (`[[ $x -eq 0 ]]` runs the value of `x` as shell, as
 * `echo $((x))` does).
 */
const ARITHMETIC_TEST_OPERATORS = new Set([
  "-eq",
  "-ne",
  "-lt",
  "-le",
  "-gt",
  "-ge",
]);

/**
 * A `declare`/`local`/`typeset`/`readonly`/`export` flag setting the integer attribute.
 */
const INTEGER_ATTRIBUTE_FLAG = /^-[a-z]*i[a-z]*$/i;

/**
 * A declaration flag that makes the name a nameref, whose expansion is itself a
 * name the shell may read as an array subscript.
 */
const NAMEREF_FLAG = /^-[a-z]*n[a-z]*$/i;

/**
 * Whether a node's subtree holds arithmetic evaluation the gate cannot see into.
 *
 * Arithmetic is a hidden execution host: an assignment's value is re-parsed as
 * an expression when it is evaluated, so code carried in a quoted literal
 * (`x='a[$(rm y)]'; echo $((x))`) runs without any `command_substitution` node.
 * The enum demonstrates it, so the gate cannot treat "the parse found no
 * command" as "nothing runs" wherever arithmetic is involved.
 *
 * Detected here, as a fact about the unit, so the gate can floor an `allow`:
 *
 * - `$(( … ))` holding anything but literals;
 * - `(( … ))`, which the grammar reads as a `compound_statement` opening `((`;
 * - `for (( … ))`, which evaluates its three clauses arithmetically;
 * - `[[ a -eq b ]]`, whose arithmetic operators evaluate their operands;
 * - a substring expansion with a computed offset (`${PATH:x}`) or a subscript
 *   that is not a literal index (`${a[x]}`, `a[x]=1`);
 * - `let`, whose every argument is an expression;
 * - a declaration the integer attribute could reach — a literal `-i` flag, and
 *   also a quoted or computed one (`declare "-i" n`, `declare $f n`), which
 *   bash strips before reading — and a nameref declaration (`declare -n r`),
 *   whose expansion reads the stored name;
 * - an indirect expansion whose inner name is computed (`${!x}`);
 * - `unset` of anything but a plain name (`unset 'a[$(rm y)]'`), which evaluates
 *   the subscript.
 *
 * Recursion is deliberate: a substitution or subshell wrapping an arithmetic
 * expression is floored by its own unit too, and over-marking only ever asks
 * more.
 *
 * Several cases are flagged whatever their operands (`for (( … ))`, `let`, a
 * `-i` declaration, `unset` of a computed name): their clause is arithmetic by
 * construction, so the fail-closed direction costs an ask rather than a proof.
 */
export function hostsComputedArithmetic(node: TSNode): boolean {
  switch (node.type) {
    case "arithmetic_expansion":
      return !isLiteralArithmetic(node);
    case "compound_statement":
      // `(( … ))` is the only compound statement that opens with two parens.
      if (node.text.startsWith("((")) return !isLiteralArithmetic(node);
      break;
    case "c_style_for_statement":
      return true;
    case "expansion":
      if (hasComputedSubstring(node)) return true;
      if (isComputedIndirectExpansion(node)) return true;
      break;
    case "subscript":
      if (hasComputedIndex(node)) return true;
      break;
    case "test_command":
      if (hasArithmeticComparison(node)) return true;
      break;
    case "declaration_command":
      if (declaresArithmetic(node)) return true;
      break;
    case "unset_command":
      if (unsetsComputedName(node)) return true;
      break;
    case "command":
      if (namesArithmeticCommand(node)) return true;
      break;
  }
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.isNamed && hostsComputedArithmetic(child)) return true;
  }
  return false;
}

/** Every named node beneath an arithmetic expression is a literal building block. */
function isLiteralArithmetic(node: TSNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child?.isNamed) continue;
    if (!LITERAL_ARITHMETIC_NODE_TYPES.has(child.type)) return false;
    if (!isLiteralArithmetic(child)) return false;
  }
  return true;
}

/** A `[[ … ]]` comparison whose operator evaluates both operands arithmetically. */
function hasArithmeticComparison(node: TSNode): boolean {
  const operator = findTestOperator(node);
  return operator !== undefined && ARITHMETIC_TEST_OPERATORS.has(operator.text);
}

/** The `test_operator` beneath a `[[ … ]]` operand node, when there is one. */
function findTestOperator(node: TSNode): TSNode | undefined {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child?.isNamed) continue;
    if (child.type === "test_operator") return child;
    const found = findTestOperator(child);
    if (found) return found;
  }
  return undefined;
}

/**
 * A `declare`/`local`/`typeset`/`readonly`/`export` whose flag list could set
 * the integer attribute.
 *
 * The flags are the children before the first operand. A literal flag is a
 * `word`; anything else there (`declare "-i" n`, `declare $f n`) is a flag bash
 * strips or expands before reading, so it fails closed.
 */
function declaresArithmetic(node: TSNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child?.isNamed) continue;
    const isOperand =
      child.type === "variable_assignment" ||
      child.type === "variable_name" ||
      child.type === "subscript";
    if (isOperand) return false;
    if (child.type !== "word") return true;
    if (INTEGER_ATTRIBUTE_FLAG.test(child.text)) return true;
    if (NAMEREF_FLAG.test(child.text)) return true;
  }
  return false;
}

/**
 * An `unset` whose argument is not a plain name, so a subscript is evaluated.
 *
 * The option words (`unset -v X`, `unset -f fn`) name what kind of name follows,
 * not a name, so they are skipped rather than flagged.
 */
function unsetsComputedName(node: TSNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child?.isNamed) continue;
    if (child.type === "word" && child.text.startsWith("-")) continue;
    if (child.type === "variable_name") continue;
    return true;
  }
  return false;
}

/**
 * An indirect expansion whose inner name is evaluated: `${!x}` reads `x`'s value
 * as a name, and a value shaped like `a[code]` has its subscript evaluated as
 * arithmetic, the way `${a[x]}` does.
 *
 * The listing forms `${!x[@]}`, `${!x[*]}`, `${!x@}`, and `${!x*}` name no
 * subscript, so they stay literal; everything else fails closed.
 */
function isComputedIndirectExpansion(node: TSNode): boolean {
  if (!node.text.startsWith("${!")) return false;
  const inner = node.text.slice(3, -1);
  return !/(\[[@*]\]|[@*])$/.test(inner);
}

/**
 * A `subscript` whose index is anything but a literal number or the `@`/`*`
 * slice of every element.
 *
 * The grammar gives a `subscript` its name and its index as the first and second
 * named children. A bare identifier (`a[x]`) is a `word` and arithmetic still
 * evaluates `x`'s value as shell, so it fails closed — including an associative
 * array's key, which the parse cannot tell apart from a variable name.
 */
function hasComputedIndex(node: TSNode): boolean {
  const members: TSNode[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.isNamed) members.push(child);
  }
  const index = members[1];
  if (index === undefined) return false;
  if (index.type === "number") return false;
  return index.text !== "@" && index.text !== "*";
}

/**
 * A substring expansion whose offset or length is computed: `${PATH:x}`
 * evaluates `x`'s value as arithmetic, where `${PATH:5:2}` is literal.
 *
 * Only a `:` that starts the offset counts. Parameter defaulting (`${x:-y}`,
 * `${x:=y}`, `${x:?y}`, `${x:+y}`) and any pattern operator before the colon
 * (`${x%%:*}`, `${PATH//:/ }`) decide no arithmetic, so their colons are not
 * offsets; the first operator decides, which fails closed for a pattern
 * expansion carrying a colon (`${x#*:}`).
 */
function hasComputedSubstring(node: TSNode): boolean {
  const inner = node.text.slice(2, -1);
  const colon = inner.indexOf(":");
  if (colon === -1) return false;
  if (/[#%/]/.test(inner.slice(0, colon))) return false;
  const offset = inner.slice(colon + 1);
  if (/^[-+=?]/.test(offset)) return false;
  return !/^\s*-?[0-9]+(\s*:\s*-?[0-9]+)?\s*$/.test(offset);
}

/** A `let` command, whose every argument is evaluated arithmetically. */
function namesArithmeticCommand(node: TSNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.isNamed && child.type === "command_name") return child.text === "let";
  }
  return false;
}
