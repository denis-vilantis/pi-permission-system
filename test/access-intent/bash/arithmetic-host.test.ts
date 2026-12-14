import { beforeAll, describe, expect, it } from "vitest";

import { hostsComputedArithmetic } from "#src/access-intent/bash/arithmetic-host";
import { type TSNode, warmBashParser } from "#src/access-intent/bash/parser";

/** Parse `command` and return the first node of `nodeType`. */
async function nodeOfType(command: string, nodeType: string): Promise<TSNode> {
  const { getParser } = await import("#src/access-intent/bash/parser");
  const parser = await getParser();
  const tree = parser.parse(command);
  if (!tree) throw new Error("parser.parse returned null");
  const found = find(tree.rootNode);
  if (!found) throw new Error(`no ${nodeType} node in: ${command}`);
  return found;

  function find(node: TSNode): TSNode | undefined {
    if (node.type === nodeType) return node;
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (!child) continue;
      const found = find(child);
      if (found) return found;
    }
    return undefined;
  }
}

beforeAll(async () => {
  await warmBashParser();
});

describe("hostsComputedArithmetic", () => {
  it.each([
    ["echo $((x))", "arithmetic_expansion"],
    ["echo $((1 + $y))", "arithmetic_expansion"],
    ["echo $(( $(printf 1) ))", "arithmetic_expansion"],
    ["echo $(( ${HOME} ))", "arithmetic_expansion"],
    ["echo $(( x + 1 ))", "arithmetic_expansion"],
    ["(( x ))", "compound_statement"],
    ["(( x++ ))", "compound_statement"],
    ["[[ $x -eq 0 ]]", "test_command"],
    ["[[ 1 -lt $y ]]", "test_command"],
    ["[[ a -gt b ]]", "test_command"],
    ["let x=y", "command"],
    // `let` evaluates every argument as an expression, so even a literal
    // argument is floored: the fail-closed direction costs an ask.
    ["let x=1", "command"],
    ["declare -i n", "declaration_command"],
    ["local -i n", "declaration_command"],
    ["readonly -i n", "declaration_command"],
    ["declare -ix n=1", "declaration_command"],
    ["a[$i]=1", "variable_assignment"],
    ["a[1+2]=3", "variable_assignment"],
    ["echo ${PATH:x}", "expansion"],
    ["echo ${!x}", "expansion"],
    ["echo ${a[x]}", "subscript"],
    ["for ((i=0;i<n;i++)); do echo $i; done", "c_style_for_statement"],
    ["unset 'a[$(id)]'", "unset_command"],
    ['declare "-i" n', "declaration_command"],
    ["declare $f n", "declaration_command"],
    ["m[foo]=1", "variable_assignment"],
    ["declare -n r=x", "declaration_command"],
    ["local -n r=x", "declaration_command"],
    ["declare -ir n=1", "declaration_command"],
  ])("marks the arithmetic in %s", async (command, nodeType) => {
    expect(hostsComputedArithmetic(await nodeOfType(command, nodeType))).toBe(
      true,
    );
  });

  it.each([
    ["echo $((1 + 2))", "arithmetic_expansion"],
    ["echo $(( (1 + 2) * 3 ))", "arithmetic_expansion"],
    ["echo $(( 1 ? 2 : 3 ))", "arithmetic_expansion"],
    ["(( 1 + 2 ))", "compound_statement"],
    ["[[ $x == 1 ]]", "test_command"],
    ["[[ $x =~ ^a ]]", "test_command"],
    ["declare n=1", "declaration_command"],
    ["declare -- n=1", "declaration_command"],
    ["a[1]=2", "variable_assignment"],
    ["echo ${arr[@]}", "subscript"],
    ["echo ${arr[*]}", "subscript"],
    ["echo ${a[1]}", "subscript"],
    ["echo ${!x[@]}", "expansion"],
    ["echo ${!x*}", "expansion"],
    ["echo ${!x@}", "expansion"],
    ["echo ${x:5}", "expansion"],
    ["echo ${x:5:2}", "expansion"],
    ["echo ${x: -1}", "expansion"],
    ['echo "${x%%:*}"', "expansion"],
    ['echo "${x:-fallback}"', "expansion"],
    ["unset X", "unset_command"],
    ["unset -v X", "unset_command"],
    ["unset -f fn", "unset_command"],
    ["echo hi", "command"],
  ])("leaves literal arithmetic in %s alone", async (command, nodeType) => {
    expect(hostsComputedArithmetic(await nodeOfType(command, nodeType))).toBe(
      false,
    );
  });

  it("marks a command hosting an arithmetic expression", async () => {
    expect(
      hostsComputedArithmetic(await nodeOfType("echo $((x))", "command")),
    ).toBe(true);
  });

  it("marks a substitution wrapping an arithmetic expression", async () => {
    expect(
      hostsComputedArithmetic(
        await nodeOfType("x=$(echo $((y)))", "variable_assignment"),
      ),
    ).toBe(true);
  });
});
