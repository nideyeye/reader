/**
 * AI 问书: a WeRead-style chat about the book on screen.
 *
 * The conversation lives on the server, keyed by reader×book — the panel is only
 * a window on it, so it survives reopenings and devices. The current turn streams
 * in place: the question becomes a bubble at once, the answer fills a card below
 * it token by token, and a thinking delta (when the model produces one) folds
 * into a 深度思考 block the way WeRead shows its own.
 *
 * Sending is blocked while a turn streams, and 停止 abandons one: whatever the
 * answer has said so far is what the server kept, so every outcome — done,
 * stopped, failed — ends by re-reading the history, which is the single source
 * of truth rather than something this panel re-derives.
 */
import { type JSX, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Sheet } from './sheet.tsx';
import { Button } from './toolkit.tsx';
import { Icon } from './icon.tsx';

interface Turn {
  id: number | null;
  role: 'user' | 'assistant';
  content: string;
  reasoning: string;
}

export function AiAskbookSheet({
  bookId,
  bookTitle,
  history,
  ask,
  clear,
  onClose,
}: {
  bookId: string;
  bookTitle: string;
  history(): Promise<{ messages: Turn[] }>;
  ask(
    question: string,
    handlers: { onDelta(text: string): void; onReasoning(text: string): void },
    signal: AbortSignal,
  ): Promise<void>;
  clear(): Promise<void>;
  onClose(): void;
}): JSX.Element {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [stream, setStream] = useState<{ content: string; reasoning: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const inFlight = useRef<AbortController | null>(null);
  const scrollBox = useRef<HTMLDivElement | null>(null);
  /** Follow the stream only while the reader is at the bottom; a scrollback is respected. */
  const pinned = useRef(true);

  useEffect(() => {
    const controller = new AbortController();
    history()
      .then((data) => {
        if (!controller.signal.aborted) {
          setTurns(data.messages);
          setState('ready');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('error');
      });
    return () => {
      controller.abort();
      inFlight.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

  useLayoutEffect(() => {
    if (pinned.current && scrollBox.current) scrollBox.current.scrollTop = scrollBox.current.scrollHeight;
  }, [turns, stream]);

  function stop(): void {
    inFlight.current?.abort();
  }

  function send(question: string): void {
    const trimmed = question.trim();
    if (!trimmed || stream) return;
    setError('');
    setDraft('');
    const optimistic: Turn = { id: null, role: 'user', content: trimmed, reasoning: '' };
    setTurns((previous) => [...previous, optimistic]);
    setStream({ content: '', reasoning: '' });
    const controller = new AbortController();
    inFlight.current = controller;
    const reconcile = () => {
      history()
        .then((data) => {
          setTurns(data.messages);
          setState('ready');
        })
        .catch(() => {
          // Keep the optimistic exchange on screen when the re-read fails; the
          // server still holds the truth for the next opening.
        });
    };
    ask(
      trimmed,
      {
        onDelta: (text) =>
          setStream((current) => (current ? { ...current, content: current.content + text } : current)),
        onReasoning: (text) =>
          setStream((current) => (current ? { ...current, reasoning: current.reasoning + text } : current)),
      },
      controller.signal,
    )
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : 'AI 请求失败，请稍后再试');
      })
      .finally(() => {
        if (inFlight.current === controller) inFlight.current = null;
        setStream(null);
        reconcile();
      });
  }

  function restart(): void {
    inFlight.current?.abort();
    clear()
      .then(() => {
        setTurns([]);
        setState('ready');
        setError('');
      })
      .catch((failure) => setError(failure instanceof Error ? failure.message : '清空失败，请稍后再试'));
  }

  return (
    <Sheet
      title="AI 问书"
      subtitle={bookTitle}
      className="ai-askbook-sheet"
      onClose={() => {
        if (stream) stop();
        onClose();
      }}
      actions={
        <button
          type="button"
          className="ai-askbook-restart"
          disabled={stream !== null || state === 'loading'}
          onClick={restart}
          title="清空本书对话，开始新对话"
        >
          新对话
        </button>
      }
    >
      <div className="ai-askbook">
        <div
          className="ai-askbook-thread"
          ref={scrollBox}
          onScroll={(event) => {
            const box = event.currentTarget;
            pinned.current = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
          }}
        >
          {state === 'loading' && <p className="ai-askbook-status">正在读取对话…</p>}
          {state === 'error' && <p className="ai-askbook-error">对话读取失败，请关闭后重试。</p>}
          {state === 'ready' && turns.length === 0 && !stream && (
            <p className="ai-askbook-hint">问书中事，答读者问。关于本书的任何问题，都可以在这里提出。</p>
          )}
          {turns.map((turn) =>
            turn.role === 'user' ? (
              <p key={turn.id ?? turn.content} className="ai-askbook-question">
                {turn.content}
              </p>
            ) : (
              <article key={turn.id ?? turn.content} className="ai-askbook-answer">
                <Thinking reasoning={turn.reasoning} streaming={false} />
                <Markdown text={turn.content} />
              </article>
            ),
          )}
          {stream && (
            <article className="ai-askbook-answer is-streaming" aria-live="polite">
              <Thinking reasoning={stream.reasoning} streaming={stream.content.length === 0} />
              <Markdown text={stream.content} />
            </article>
          )}
          {error && (
            <p className="ai-askbook-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <form
          className="ai-askbook-composer"
          onSubmit={(event) => {
            event.preventDefault();
            send(draft);
          }}
        >
          <input
            type="text"
            value={draft}
            disabled={stream !== null}
            maxLength={2000}
            placeholder="提出问题，获得来自书籍的解答"
            aria-label="向 AI 问书提问"
            onChange={(event) => setDraft(event.target.value)}
          />
          {stream ? (
            <Button type="button" onClick={stop}>
              停止
            </Button>
          ) : (
            <button type="submit" className="ai-askbook-send" aria-label="发送问题" disabled={!draft.trim()}>
              <Icon name="arrow-up" size={16} />
            </button>
          )}
        </form>
      </div>
    </Sheet>
  );
}

/** The folded 深度思考 block: absent without reasoning, collapsed while a fresh one streams. */
function Thinking({ reasoning, streaming }: { reasoning: string; streaming: boolean }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  if (!reasoning) return null;
  return (
    <div className={open ? 'ai-askbook-thinking is-open' : 'ai-askbook-thinking'}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        {streaming ? '正在深度思考…' : '已深度思考'}（{reasoning.length} 字）
      </button>
      {open && <p>{reasoning}</p>}
    </div>
  );
}

/**
 * The little Markdown an answer needs: **bold**, *italic*, `code`, list lines and
 * paragraphs. Built from text nodes only — an answer is model output, and model
 * output never becomes markup this app trusts.
 */
export function Markdown({ text }: { text: string }): JSX.Element {
  const blocks: Array<{
    kind: 'p' | 'li' | 'h';
    depth: number;
    runs: Array<{ text: string; bold: boolean; code: boolean; italic: boolean }>;
  }> = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: 'h', depth: heading[1]!.length, runs: inlineRuns(heading[2]!) });
      continue;
    }
    const bullet = /^\s*(?:[-*•]|\d+[.、)]）?)\s+/.exec(line);
    blocks.push({
      kind: bullet ? 'li' : 'p',
      depth: 0,
      runs: inlineRuns(bullet ? line.slice(bullet[0].length) : line),
    });
  }
  const items: JSX.Element[] = [];
  const list: JSX.Element[][] = [];
  const flush = () => {
    if (list.length) {
      items.push(
        <ul key={`ul-${items.length}`}>
          {list.map((li, index) => (
            <li key={index}>{li}</li>
          ))}
        </ul>,
      );
      list.length = 0;
    }
  };
  blocks.forEach((block, index) => {
    if (block.kind === 'li') list.push(block.runs.map((run, i) => styled(run, index * 100 + i)));
    else {
      flush();
      if (block.kind === 'h') {
        // Every level renders as one visual rank: answers use headings for
        // structure, not for an outline, and a flat scale reads better in a card.
        items.push(
          <h4 key={index} className="ai-askbook-heading">
            {block.runs.map((run, i) => styled(run, index * 100 + i))}
          </h4>,
        );
      } else items.push(<p key={index}>{block.runs.map((run, i) => styled(run, index * 100 + i))}</p>);
    }
  });
  flush();
  return <div className="ai-askbook-markdown">{items}</div>;
}

interface Run {
  text: string;
  bold: boolean;
  code: boolean;
  italic: boolean;
}

/** Splits one line into styled runs: bold/italic pairs, inline code, plain text. */
function inlineRuns(line: string): Run[] {
  const runs: Run[] = [];
  const pattern = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\n]+\*)/g;
  let cursor = 0;
  for (const match of line.matchAll(pattern)) {
    if (match.index > cursor)
      runs.push({ text: line.slice(cursor, match.index), bold: false, code: false, italic: false });
    const token = match[0];
    if (token.startsWith('`')) runs.push({ text: token.slice(1, -1), bold: false, code: true, italic: false });
    else if (token.startsWith('**') || token.startsWith('__'))
      runs.push({ text: token.slice(2, -2), bold: true, code: false, italic: false });
    else runs.push({ text: token.slice(1, -1), bold: false, code: false, italic: true });
    cursor = match.index + token.length;
  }
  if (cursor < line.length) runs.push({ text: line.slice(cursor), bold: false, code: false, italic: false });
  return runs.length ? runs : [{ text: line, bold: false, code: false, italic: false }];
}

function styled(run: Run, key: number): JSX.Element {
  if (run.bold) return <strong key={key}>{run.text}</strong>;
  if (run.code) return <code key={key}>{run.text}</code>;
  if (run.italic) return <em key={key}>{run.text}</em>;
  return <span key={key}>{run.text}</span>;
}
