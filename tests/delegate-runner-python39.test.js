import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PYTHON3, REPO_ROOT } from './helpers/delegate-runner-kit.js';

// The runner requires Python 3.9 or later (skills/core/delegate.md). Python 3.9
// evaluates module, class and signature annotations when it runs them, and
// `X | Y` between types only exists from 3.10: one such annotation breaks
// every runner command on 3.9, whatever Python runs this suite.
const SCAN = `import ast, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
found = []

def has_union(node):
    return any(isinstance(n, ast.BinOp) and isinstance(n.op, ast.BitOr) for n in ast.walk(node))

def check(path, node):
    if node is not None and not (isinstance(node, ast.Constant) and isinstance(node.value, str)) \\
            and has_union(node):
        found.append(f"{path.relative_to(root)}:{node.lineno}")

def visit(path, body, in_function):
    for node in body:
        if isinstance(node, ast.AnnAssign) and not in_function:
            check(path, node.annotation)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            a = node.args
            for arg in [*a.posonlyargs, *a.args, *a.kwonlyargs, a.vararg, a.kwarg]:
                if arg is not None:
                    check(path, arg.annotation)
            check(path, node.returns)
            visit(path, node.body, True)
        elif isinstance(node, ast.ClassDef):
            visit(path, node.body, in_function)
        else:
            for field in ("body", "orelse", "finalbody", "handlers"):
                inner = getattr(node, field, None)
                if isinstance(inner, list):
                    visit(path, [n for n in inner if isinstance(n, ast.AST)], in_function)

for path in sorted(root.rglob("*.py")):
    tree = ast.parse(path.read_text(), str(path))
    if any(isinstance(n, ast.ImportFrom) and n.module == "__future__"
           and any(alias.name == "annotations" for alias in n.names) for n in tree.body):
        continue
    visit(path, tree.body, False)
print(json.dumps(found))
`;

describe('delegate runner on Python 3.9', () => {
  it('evaluates no X | Y annotation at run time', () => {
    const root = join(REPO_ROOT, 'skills/shared/delegate-assets');
    const found = JSON.parse(execFileSync(PYTHON3, ['-c', SCAN, root], { encoding: 'utf8' }));
    assert.deepEqual(found, [], 'quote these annotations or use Optional/Union: ' + found.join(', '));
  });
});
