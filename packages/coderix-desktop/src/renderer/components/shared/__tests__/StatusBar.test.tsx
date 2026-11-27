import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StatusBar } from '../StatusBar.js';

function render(overrides: Partial<Parameters<typeof StatusBar>[0]> = {}): string {
  return renderToStaticMarkup(
    <StatusBar
      engine="coderix"
      agentStatus="idle"
      inputTokens={1000}
      outputTokens={2000}
      cacheReadTokens={9000}
      cacheWriteTokens={0}
      contextTokens={3000}
      contextMax={128_000}
      cost={0.0123}
      currency="USD"
      sessionStartedAt={Date.now() - 120_000}
      lastActiveAt={Date.now() - 5_000}
      turnCount={3}
      stepCount={4}
      toolCallCount={7}
      {...overrides}
    />,
  );
}

describe('StatusBar stats pills', () => {
  it('renders the session summary with turns and steps', () => {
    const html = render();
    expect(html).toContain('3 轮 · 4 步');
  });

  it('renders the token total and cache hit rate inline', () => {
    const html = render();
    // 1000 uncached + 9000 cache-read + 2000 output = 12K total, 90% cached.
    expect(html).toContain('12K · 缓存 90%');
  });

  it('omits the token pill when no usage was reported', () => {
    const html = render({
      inputTokens: undefined,
      outputTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
      cost: undefined,
    });
    expect(html).not.toContain('% 缓存');
  });

  it('omits the session pill before the first turn', () => {
    const html = render({ turnCount: 0, stepCount: 0 });
    expect(html).not.toContain(' 轮 · ');
  });

  it('renders a zero total instead of hiding the cost pill', () => {
    // A zero-priced model still has a cost; hiding the pill made those
    // conversations look like they had no spend at all.
    const html = render({ cost: 0, currency: 'CNY' });
    expect(html).toContain('¥0.00');
    expect(html).not.toContain('&lt;¥0.01');
  });

  it('renders sub-cent spend as a "<0.01" placeholder', () => {
    const html = render({ cost: 0.004, currency: 'CNY' });
    expect(html).toContain('&lt;¥0.01');
  });

  it('never renders a negative legacy total', () => {
    const html = render({ cost: -1.5, currency: 'CNY' });
    expect(html).toContain('¥0.00');
    expect(html).not.toContain('-¥');
  });

  it('renders a badge for every phase the agent can report', () => {
    // Each of these has its own labelKey/variant entry; a missing one renders
    // nothing at all, which is how a new state silently loses its badge.
    expect(render({ agentStatus: 'compacting' })).toContain('压缩上下文中…');
    expect(render({ agentStatus: 'interrupted' })).toContain('已中断');
    expect(render({ agentStatus: 'background' })).toContain('后台执行中…');
    expect(render({ agentStatus: 'waiting' })).toContain('等待输入…');
  });
});

describe('StatusBar workspace pill', () => {
  it('shows the folder name inline and the full path in the popover', () => {
    const html = render({ workspacePath: '/Users/wang/codeagent/coderix_main' });
    // Inline label is the last path segment; the dialog body is the full path.
    expect(html).toContain('coderix_main');
    expect(html).toContain('/Users/wang/codeagent/coderix_main');
    // Display-only: no editable input, browse button, or confirm action.
    expect(html).not.toContain('<input');
    expect(html).not.toContain('浏览文件夹');
  });

  it('is absent when no workspace path was given', () => {
    const html = render();
    expect(html).not.toContain('工作区');
  });
});
