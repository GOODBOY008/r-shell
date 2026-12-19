import { describe, expect, it } from 'vitest';
import { parseSnippetTemplate, validSnippetValue } from '../snippet-parameters';

describe('Quick Command parameters', () => {
  it('keeps field order, takes the first defined default and expands repeated values', () => {
    const template = parseSnippetTemplate('echo {{service}} {{实例=北京}} {{service=nginx}} {{service=httpd}}');
    expect([...template.defaults]).toEqual([['service', 'nginx'], ['实例', '北京']]);
    expect(template.render(template.defaults)).toBe('echo nginx 北京 nginx nginx');
  });

  it('preserves unrelated shell and template expressions, and escapes literal parameters', () => {
    const literal = 'echo $HOME ${USER} ${{name}} {{.Names}} {{range .Items}}{{.ID}}{{else}}-{{end}} {{{name}}} {{123}} {{x.y}}';
    const template = parseSnippetTemplate(literal + ' \\{{path}} \\{{host=web01}}');
    expect(template.defaults.size).toBe(0);
    expect(template.render(template.defaults)).toBe(literal + ' {{path}} {{host=web01}}');
  });

  it('keeps paths and URLs in a single argument, reusing existing quotes', () => {
    const template = parseSnippetTemplate('cp "{{path}}" \'{{path}}\' {{path}}\ncurl --url={{url}}');
    const values = new Map([['path', '/var/log/测试 app'], ['url', 'https://host/my%20file?a=1&b=2#name']]);
    expect(template.render(values)).toBe('cp "/var/log/测试 app" \'/var/log/测试 app\' "/var/log/测试 app"\ncurl --url="https://host/my%20file?a=1&b=2#name"');
  });

  it('quotes adjacent replacements independently and never treats inherited property names as values', () => {
    const template = parseSnippetTemplate('echo {{__proto__}}/{{constructor}} {{flag}}');
    expect([...template.defaults.values()]).toEqual(['', '', '']);
    expect(template.render(new Map([['__proto__', 'first part'], ['constructor', 'two words'], ['flag', '--color=auto']])))
      .toBe('echo "first part"/"two words" --color=auto');
  });

  it('keeps URL arguments quoted after comments and inside shell substitutions', () => {
    const template = parseSnippetTemplate('# it\'s a note\necho "$(curl {{url}})" "\'{{url}}\'"');
    const url = 'https://host/search?q=1&detail=full';
    expect(template.render(new Map([['url', url]]))).toBe(
      '# it\'s a note\necho "$(curl "' + url + '")" "\'' + url + '\'"',
    );
  });

  it('respects odd and even backslashes before parameters', () => {
    const template = parseSnippetTemplate('echo \\{{name}} \\\\{{name}}');
    expect(template.render(new Map([['name', 'two words']]))).toBe('echo {{name}} \\\\"two words"');
  });

  it.each(['{{x=${HOME}}}', '{{x=', '{{x={{nested}}}}', 'echo {{x}}\u202e', 'echo \x1b[201~{{x}}', 'echo\t{{x}}'])(
    'blocks malformed defaults and hidden controls in template literals (%#)', command => {
      expect(parseSnippetTemplate(command).invalid).toBe(true);
    },
  );

  it('permits multiline templates and allows the user to replace an invalid default', () => {
    const template = parseSnippetTemplate('echo {{arg=tab\there}}\r\necho {{arg}}');
    expect(template.invalid).toBe(false);
    expect(validSnippetValue(template.defaults.get('arg')!)).toBe(false);
    expect(template.render(new Map([['arg', 'fixed']]))).toBe('echo fixed\r\necho fixed');
  });

  it.each(['', '  ', '\u034f', '\ufeff', '\x00', '\x7f', '\u009b', '\u2028', '\u2066', 'a\tb', '%zz', 'a?b&&c', 'a\nb', 'a\rb', '\x1b[200~', 'a\u202Eb', '"', "'", 'a\\', '\u0060id\u0060', '$(id)', 'foo; whoami', 'a|cat', 'a>file', 'a&&cmd', 'a&b', '%PATH%'])(
    'rejects missing values, controls and shell syntax (%#)', value => {
      expect(validSnippetValue(value)).toBe(false);
      const template = parseSnippetTemplate('echo {{text}}');
      expect(template.render(new Map([['text', value]]))).toBe('echo {{text}}');
    },
  );
});
