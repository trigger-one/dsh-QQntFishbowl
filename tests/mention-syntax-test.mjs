// Outgoing @mention syntax, plan construction and the driver's draft-clearing contract.
import fs from 'node:fs';
import { parseOutgoingText } from '../lib/mentions.js';

let pass = 0;
let fail = 0;
const check = (name, actual, expected) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} -> got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
};
const ok = (name, condition, detail = '') => {
  if (condition === true) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
};

check('plain text has no mention parts', parseOutgoingText('早上好，今天也要开心'), {
  source: '早上好，今天也要开心',
  text: '早上好，今天也要开心',
  parts: [{ kind: 'text', text: '早上好，今天也要开心' }],
  mentions: [],
});

check('leading mention plus space', parseOutgoingText('@洛炙羽 你好'), {
  source: '@洛炙羽 你好',
  text: '@洛炙羽 你好',
  parts: [{ kind: 'mention', name: '洛炙羽' }, { kind: 'text', text: ' 你好' }],
  mentions: ['洛炙羽'],
});

check('inline mention stops at Chinese punctuation', parseOutgoingText('看看@洛炙羽，好吗').parts, [
  { kind: 'text', text: '看看' },
  { kind: 'mention', name: '洛炙羽' },
  { kind: 'text', text: '，好吗' },
]);

check('two mentions in one message', parseOutgoingText('@A @B 直说').parts, [
  { kind: 'mention', name: 'A' },
  { kind: 'text', text: ' ' },
  { kind: 'mention', name: 'B' },
  { kind: 'text', text: ' 直说' },
]);

const braced = parseOutgoingText('@{A B} 在吗');
check('braced mention allows spaces in a name', braced.parts, [
  { kind: 'mention', name: 'A B' },
  { kind: 'text', text: ' 在吗' },
]);
check('outgoing text without braces is what the driver types', braced.text, '@A B 在吗');

const email = parseOutgoingText('mail me at a@b.com');
check('an email address is not a mention', email.mentions, []);
check('email stays one plain text part', email.parts, [{ kind: 'text', text: 'mail me at a@b.com' }]);

const escaped = parseOutgoingText('\\@不是提及 @小明');
check('escaped @ is literal while a later mention still works', escaped.parts, [
  { kind: 'text', text: '@不是提及 ' },
  { kind: 'mention', name: '小明' },
]);

check('a mention may follow Chinese text directly', parseOutgoingText('你好@张三 在吗').mentions, ['张三']);
check('lone @ and @ plus blank are literal', parseOutgoingText(' lone @ and @ ').parts, [{ kind: 'text', text: ' lone @ and @ ' }]);
check('punctuation in a bare name must use braces', parseOutgoingText('@a.b').parts, [
  { kind: 'mention', name: 'a' },
  { kind: 'text', text: '.b' },
]);
const tooLong = `@${'x'.repeat(65)} hi`;
check('a candidate longer than 64 characters is literal text', parseOutgoingText(tooLong).mentions, []);
check('empty braces stay literal', parseOutgoingText('@{} hi').parts, [{ kind: 'text', text: '@{} hi' }]);
check('newline ends a mention and remains in the following text', parseOutgoingText('@张三\n你好').parts, [
  { kind: 'mention', name: '张三' },
  { kind: 'text', text: '\n你好' },
]);
check('plain multiline text stays one text part', parseOutgoingText('第一行\n\n第三行').parts, [
  { kind: 'text', text: '第一行\n\n第三行' },
]);
check('a mention followed by text on the next lines keeps both newlines', parseOutgoingText('@张三 第一行\n第二行\n\n第四行').parts, [
  { kind: 'mention', name: '张三' },
  { kind: 'text', text: ' 第一行\n第二行\n\n第四行' },
]);

const driver = fs.readFileSync(new URL('../resources/qqnt-driver.ps1', import.meta.url), 'utf8');
const qqnt = fs.readFileSync(new URL('../lib/qqnt.js', import.meta.url), 'utf8');
const threadChord = /function Send-ThreadKeyChord[\s\S]*?\nfunction Send-EditorLineBreak/.exec(driver)?.[0] ?? '';
ok('driver has Ctrl+End helper', /function Send-CtrlEnd/.test(driver));
ok('driver has full-draft clearing helper', /function Clear-EditorDraft/.test(driver) && /Backspace removes a whole mention chip/.test(driver));
ok('driver reads mention candidates by their exact label', /function Select-AtMentionCandidate/.test(driver) && /if \(\$it\.name -eq \$name\)/.test(driver));
ok('driver verifies real mention chips not just plain @ text', /function Get-EditorMentionNames/.test(driver) && /\$mentionsMatch/.test(driver) && /code = 'mention_unverified'/.test(driver));
ok('driver uses the structured parts plan', /function Invoke-SendText[\s\S]*\$plan = @\(\)[\s\S]*\$req\.parts[\s\S]*kind -eq 'mention'/.test(driver));
ok('driver never uses the old draft-refusal code in the text sender', !/function Invoke-SendText[\s\S]*?function Get-State/.exec(driver)?.[0].includes("code = 'editor_has_draft'"));
ok('driver reports a failed full-draft clear without pressing Enter', /code = 'draft_clear_failed'/.test(driver) && /draftCleared = \$true/.test(driver));
ok('qqnt sends structured parts alongside the text', /const parsed = parseOutgoingText\(rawBody\)/.test(qqnt) && /parts: parsed\.parts/.test(qqnt));
ok('receipts preserve draftCleared', /draftCleared: false/.test(qqnt) && /\n      draftCleared,/.test(qqnt));
ok('driver has Ctrl+Enter line-break helpers', /function Get-EditorTrailingBreakCount/.test(driver) && /function Send-EditorLineBreak/.test(driver) && /function Send-ThreadKeyChord/.test(driver) && !/keybd_event|GetAsyncKeyState/.test(driver));
ok('driver splits text on newlines and sends Ctrl+Enter between them', /\.Split\(\[char\[\]\]@\("`n"\)\)/.test(driver) && /Send-EditorLineBreak \$root \$render \$breakCount/.test(driver) && /code = 'linebreak_failed'/.test(driver));
ok('driver treats a changed draft after Ctrl+Enter as possibly submitted', /code = 'linebreak_submitted'/.test(driver) && /delivery = 'uncertain'/.test(driver));
ok('text after @mention skips only a literal space or tab, not a newline', /\$chunk\[0\] -eq ' ' -or \$chunk\[0\] -eq "`t"/.test(driver) && !/\$afterMention[^\n]*IsWhiteSpace\(\$chunk\[0\]\)/.test(driver));
ok('Ctrl+End uses the renderer thread key state for multiline draft clearing', /function Send-CtrlEnd[\s\S]*?Send-ThreadKeyChord \$render 0x11 0x23[\s\S]*?function Get-AtPanelItems/.test(driver));
ok('thread key chord restores keyboard state and detaches even after a failure', /AttachThreadInput\([^\n]+\$true\)/.test(threadChord) && /GetKeyboardState\(\$savedState\)/.test(threadChord) && /SetKeyboardState\(\$localState\)/.test(threadChord) && /finally[\s\S]*?SetKeyboardState\(\$savedState\)/.test(threadChord) && /finally[\s\S]*?AttachThreadInput\([^\n]+\$false\)/.test(threadChord));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
