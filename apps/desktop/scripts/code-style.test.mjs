import test from 'node:test';
import assert from 'node:assert/strict';
import { codeLanguages, codeTagEdit, detectLanguage, languageChoice, styleCode } from '../src/code-style.ts';

test('language picker values round-trip, including aliases and plain text', () => {
  for (const {value,label} of codeLanguages) {
    assert.equal(detectLanguage('',value).name, label);
    assert.equal(languageChoice(value),value);
  }
  assert.equal(languageChoice('language-TSX filename=example.tsx'),'typescript');
  assert.equal(languageChoice('plaintext'),'text');
  assert.equal(languageChoice('AUTO'),'');
  assert.equal(detectLanguage('print("hi")','auto title=x').name,'Python');
});

test('changing a code language preserves code, indentation, metadata and long fences', () => {
  function edit(block, value) {
    const change = codeTagEdit(block,value);
    return !change ? block : block.slice(0,change.from)+change.insert+block.slice(change.to);
  }
  const fence = '\x60'.repeat(4);
  const raw = fence + '\n  print("中文")\n\n\x60\x60\x60\n' + fence;
  const tagged = edit(raw,'python');
  assert.equal(tagged, fence+'python'+raw.slice(fence.length));
  assert.equal(edit(tagged,''), raw);
  assert.equal(edit('~~~ js title=a\nx\n~~~','javascript'),'~~~ js title=a\nx\n~~~');
  assert.equal(edit('~~~ js title=a\nx\n~~~','cpp'),'~~~ cpp title=a\nx\n~~~');
  assert.equal(edit('~~~ js title=a\nx\n~~~',''),'~~~ auto title=a\nx\n~~~');
  assert.equal(edit('plain text','python'),'plain text');
});

test('untagged code is recognized from common language features with distinct accents', () => {
  const cases = {
    Python: 'def hello(name):\n    print(name)',
    TypeScript: 'const value: number = 42;',
    JavaScript: 'const say = () => console.log("hi");',
    Rust: 'fn main() { println!("Hello"); }',
    'C++': '#include <iostream>\nint main() {}',
    C: '#include <stdio.h>\nint main() { printf("Hi"); }',
    'C#': 'using System;\nConsole.WriteLine("Hello");',
    Java: 'public class Foo { public static void main(String[] args) {} }',
    Go: 'package main\nfunc main() { fmt.Println("Hi") }',
    Kotlin: 'fun main() { println("Hi") }',
    Swift: 'func square(_ x: Int) -> Int { return x*x }',
    PHP: '<?php echo "Hi"; ?>',
    Ruby: 'def hello\n  puts "Hi"\nend',
    SQL: 'SELECT name, id FROM users;',
    Shell: '#!/bin/bash\necho "Hi"',
    PowerShell: 'Get-Content -Path example.txt',
    HTML: '<h1>Hello</h1>',
    CSS: '.card { color: blue; }',
    JSON: '{"description": "const x = 3"}',
    YAML: 'version: 1\nitems:\n  - hello',
    R: 'data <- data.frame(x = 1:3)',
    MATLAB: 'function y = square(x)\n  y = x.^2;\nend',
  };
  const hues = new Set();
  for (const [name, code] of Object.entries(cases)) {
    const lang = detectLanguage(code);
    assert.equal(lang?.name, name, code);
    hues.add(lang.hue);
  }
  assert.equal(hues.size, Object.keys(cases).length);
});

test('explicit tags win and ambiguous text is left alone', () => {
  assert.equal(detectLanguage('def hello():', 'language-JS title=demo').name, 'JavaScript');
  assert.equal(detectLanguage('x', 'tsx').name, 'TypeScript');
  assert.equal(detectLanguage('x', 'py').name, 'Python');
  for (const code of ['Select a file to start', 'x + y', '这段文字没有代码', '']) {
    assert.equal(detectLanguage(code), undefined);
  }
  assert.deepEqual(styleCode('print(1)', 'text').spans, []);
  assert.deepEqual(styleCode('const x = 1', 'custom').spans, []);
});

test('token ranges preserve source offsets, escaped strings and comments', () => {
  const code = 'const message = "🙂 // \\""; run(2.5); // return 3';
  const {spans} = styleCode(code, 'js');
  assert.deepEqual(spans.map(({from, to, kind}) => [kind,code.slice(from,to)]), [
    ['keyword', 'const'], ['string', '"🙂 // \\""'], ['call', 'run'],
    ['number', '2.5'], ['comment', '// return 3'],
  ]);
  assert.equal(styleCode('print("#") # hi', 'py').spans.at(-1).kind, 'comment');
  assert.equal(styleCode('SELECT 4 -- hello', 'sql').spans.at(-1).kind, 'comment');
});

test('language detection and styling have independent size limits', () => {
  assert.equal(detectLanguage(' '.repeat(2500)+'fn main() {}'), undefined);
  const result = styleCode('print(1)\n'.repeat(2000), '');
  assert.equal(result.lang.name, 'Python');
  assert.deepEqual(result.spans, []);
});
