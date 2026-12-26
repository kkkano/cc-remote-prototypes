import { useEffect, useLayoutEffect, useRef, useState, type SetStateAction } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn, Unconfirmed } from '../lib/conn.ts';
import { draftKey, kvDel, kvGet, kvSet } from '../lib/store.ts';

type Review = { text: string; reason: string };

/** 当前草稿和待核实的上一条输入分开保存，迟到的回执不会改写新草稿。 */
export function useInputDraft(session: SessionInfo, mode: 'thread' | 'term') {
  const sid = session.sid;
  const key = mode === 'thread' ? draftKey(sid) : `term:${draftKey(sid)}`;
  const reviewKey = `review:${conn.state.device?.id}:${key}`;
  const [text, updateText] = useState('');
  const [review, setReview] = useState<Review>();
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [draftStatus, setDraftStatus] = useState('');
  const [loaded, setLoaded] = useState(false);
  const latest = useRef('');
  const dirty = useRef(false);
  const edited = useRef(false);
  const inflight = useRef(false);
  const composing = useRef(false);
  const composition = {
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: () => { composing.current = false; },
  };
  const setText = (value: SetStateAction<string>) => {
    edited.current = true;
    updateText(value);
  };
  useEffect(() => {
    let mounted = true;
    void Promise.all([kvGet<string>(key), kvGet<Review>(reviewKey)]).then(([draft, previous]) => {
      if (!mounted) return;
      if (draft && !edited.current) {
        latest.current = draft;
        updateText(draft);
        setDraftStatus('已恢复草稿');
      }
      setReview(previous);
      setLoaded(true);
    });
    const flush = () => {
      if (dirty.current) void (latest.current ? kvSet(key, latest.current) : kvDel(key));
    };
    const onVisibility = () => {
      if (document.hidden) flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [key, reviewKey]);

  useLayoutEffect(() => {
    if (!edited.current || text === latest.current) return;
    latest.current = text;
    dirty.current = true;
    setDraftStatus('');
    const timer = setTimeout(() => {
      dirty.current = false;
      if (text) void kvSet(key, text).then(() => {
        if (latest.current === text) setDraftStatus('草稿已保存');
      });
      else void kvDel(key);
    }, 300);
    return () => clearTimeout(timer);
  }, [key, text]);

  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2500);
    return () => clearTimeout(timer);
  }, [feedback]);

  const clearReview = () => {
    setReview(undefined);
    void kvDel(reviewKey);
  };
  const submitText = async (send: () => Promise<void>) => {
    if (inflight.current || composing.current || review || !loaded) return false;
    if (!conn.ready(sid)) {
      setFeedback('尚未同步，未写入');
      return false;
    }
    inflight.current = true;
    setSending(true);
    setFeedback('');
    const backup = { text, reason: '结果待核实' };
    void kvSet(reviewKey, backup);
    latest.current = '';
    dirty.current = false;
    setDraftStatus('');
    setText('');
    void kvDel(key);
    try {
      await send();
      clearReview();
      const current = conn.state.sessions.find((s) => s.sid === sid);
      setFeedback(current?.turn?.id === session.turn?.id ? '已写入，等待电脑反馈' : '已写入');
      return true;
    } catch (err) {
      const reason = err instanceof Unconfirmed ? '结果待核实' : (err as Error).message;
      const failed = { text, reason };
      setReview(failed);
      void kvSet(reviewKey, failed);
      return false;
    } finally {
      inflight.current = false;
      setSending(false);
    }
  };
  const status = review ? (
    <details className="input-review">
      <summary>{review.reason} · 核对上次输入</summary>
      <pre>{review.text}</pre>
      <button type="button" onClick={() => {
        setText((t) => t ? `${t}\n${review.text}` : review.text);
        clearReview();
      }}>{text ? '追加到草稿' : '放回输入框'}</button>
      <button type="button" onClick={clearReview}>已核对</button>
    </details>
  ) : (sending || feedback) && <div className="input-feedback" aria-live="polite">{sending ? '正在写入…' : feedback}</div>;
  return { text, setText, submitText, status, draftStatus, composition, composing, canSend: loaded && !sending && !review && conn.ready(sid) };
}
