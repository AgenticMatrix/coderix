import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToolRenderer } from '../ToolRenderer.js';

function render(
  toolName: string,
  toolInput: Record<string, unknown>,
  state: 'executing' | 'done' = 'done',
  reveal = false,
): string {
  return renderToStaticMarkup(
    <ToolRenderer toolName={toolName} toolInput={toolInput} state={state} reveal={reveal} />,
  );
}

describe('ToolRenderer', () => {
  it('renders a Listen call whose duration is a number', () => {
    // Listen's schema declares `duration` as a number (seconds). The collapsed
    // header used to hand it to a string helper, so `text.slice` ran on a
    // number and took the renderer down with "text.slice is not a function".
    const html = render('Listen', { duration: 240, reason: 'waiting on sub-agent' });
    expect(html).toContain('240s');
  });

  it('renders a Listen call with a missing or unexpected duration', () => {
    expect(() => render('Listen', {})).not.toThrow();
    const html = render('Listen', { duration: { raw: 240 } });
    expect(html).toContain('raw');
    expect(html).toContain('240');
  });

  it('stringifies non-string tool input fields instead of throwing', () => {
    const html = render('Bash', { command: 'ls', description: 42 });
    expect(html).toContain('42');
  });

  it('truncates a long header value with an ellipsis', () => {
    const html = render('Bash', { command: 'ls', description: 'x'.repeat(120) });
    expect(html).toContain('…');
    expect(html).not.toContain('x'.repeat(120));
  });

  it('renders an edit diff when old/new strings arrive as non-strings', () => {
    // The diff splits both sides, so a numeric/object value must be coerced
    // instead of reaching String.prototype.split.
    const html = render(
      'Edit',
      { file_path: 'a.ts', old_string: 1, new_string: { a: 2 } },
      'done',
      true,
    );
    expect(html).toContain('a.ts');
  });
});