(() => {
  'use strict';

  const installKey = '__koseiCancelReviewUxV1';
  if (window[installKey]) return;
  window[installKey] = true;

  const genericLabels = new Set(['中止', '停止', 'キャンセル', '中止する', '停止する']);
  const decoratedSelector = '[data-kosei-review-cancel="true"]';
  const hintAttribute = 'data-kosei-review-cancel-hint';
  const noticeId = 'kosei-review-cancel-notice';
  const noticeMessageId = 'kosei-review-cancel-notice-message';
  const startJobPattern = /\/api\/review\/jobs(?:[?#]|$)/;

  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();

  // innerText は読むたびにレイアウトを確定させる（強制レイアウト）。校正中は進捗の再描画や PDF の描画で
  // DOM が頻繁に変わり、そのたびに全ボタンと祖先の innerText を読んでいたので、textContent を使う。
  function buttonLabel(button) {
    return normalize(
      button.textContent ||
      button.getAttribute('aria-label') ||
      button.getAttribute('title')
    );
  }

  function reviewContext(button) {
    let node = button;
    let text = '';
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      // body / html まで上がると、画面全体（埋め込みの大きな script を含む）を読むことになり、
      // どの「キャンセル」も校正の中止と見なしてしまう。文脈はその手前までで判断する。
      if (node === document.body || node === document.documentElement) break;
      text += ' ' + normalize(node.textContent);
      if (node.id === 'autoReviewCard' || node.hasAttribute?.('data-auto-review')) break;
    }
    return text;
  }

  function isReviewCancelButton(button) {
    if (!(button instanceof Element)) return false;
    if (!button.matches('button,[role="button"]')) return false;
    if (button.matches('[data-kosei-app-exit], [aria-label*="終了"], [title*="終了"]')) return false;

    const label = buttonLabel(button);
    if (label === '校正を中止' || label === '中止しています…') return true;
    if (!genericLabels.has(label)) return false;

    const context = reviewContext(button);
    return /(校正|整合性|レビュー|一括校正|回答待機|パケット)/.test(context);
  }

  function setCancelButtonState(button, state) {
    if (!(button instanceof Element)) return;
    button.setAttribute('data-kosei-review-cancel', 'true');
    button.setAttribute('aria-label', state === 'cancelling' ? '校正を中止しています' : '実行中の校正を中止');
    button.setAttribute(
      'title',
      state === 'cancelling'
        ? '校正を中止しています。停止後は未取り込み結果を破棄して終了できます。'
        : '実行中の校正を中止します。中止後は未取り込み結果を破棄して終了できます。'
    );
    if (state === 'cancelling') {
      button.textContent = '中止しています…';
      button.setAttribute('aria-busy', 'true');
      button.disabled = true;
    } else {
      button.textContent = '校正を中止';
      button.removeAttribute('aria-busy');
    }
  }

  function ensureHint(button) {
    const parent = button.parentElement;
    if (!parent || parent.querySelector(`[${hintAttribute}]`)) return;

    const hint = document.createElement('span');
    hint.setAttribute(hintAttribute, 'true');
    hint.textContent = '中止すると未取り込みの校正結果を破棄し、停止後にそのまま終了できます。';
    hint.style.display = 'block';
    hint.style.marginTop = '6px';
    hint.style.fontSize = '12px';
    hint.style.lineHeight = '1.45';
    hint.style.opacity = '0.78';
    parent.appendChild(hint);
  }

  function hideNotice() {
    const notice = document.getElementById(noticeId);
    if (!notice || notice.hidden) return;
    const hadFocus = notice.contains(document.activeElement);
    notice.hidden = true;
    notice.style.display = 'none';
    const message = document.getElementById(noticeMessageId);
    if (message) message.textContent = '';
    // 閉じるボタンにあったフォーカスを宙に浮かせない。
    if (hadFocus) {
      const card = document.getElementById('autoReviewCard');
      if (card && !card.hidden) {
        if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
        card.focus({ preventScroll: true });
      } else if (document.body) {
        document.body.focus?.();
      }
    }
  }

  // 中止の結果のお知らせ。画面の右下に固定で出るので、閉じるボタンを付け、次の校正を始めたら消す
  // （以前は閉じる手段がなく、次の校正の間も残り続けた）。読み上げは本文の部分だけを live region にする
  // （閉じるボタンの名前まで読み上げないように）。
  let latestNoticeMessage = '';
  function showNotice(message, isError = false) {
    latestNoticeMessage = message;
    let notice = document.getElementById(noticeId);
    let messageNode = document.getElementById(noticeMessageId);
    let created = false;
    if (!notice || !messageNode) {
      if (notice) notice.remove();
      created = true;
      notice = document.createElement('div');
      notice.id = noticeId;
      notice.style.position = 'fixed';
      notice.style.right = '18px';
      notice.style.bottom = '18px';
      notice.style.zIndex = '2147483647';
      notice.style.maxWidth = '420px';
      notice.style.padding = '12px 14px';
      notice.style.borderRadius = '10px';
      notice.style.boxShadow = '0 8px 28px rgba(0,0,0,.24)';
      notice.style.fontSize = '13px';
      notice.style.lineHeight = '1.5';
      notice.style.background = '#ffffff';
      notice.style.color = '#1f2937';
      notice.style.border = '1px solid #cbd5e1';
      notice.style.display = 'flex';
      notice.style.alignItems = 'flex-start';
      notice.style.gap = '10px';

      messageNode = document.createElement('div');
      messageNode.id = noticeMessageId;
      messageNode.setAttribute('role', 'status');
      messageNode.setAttribute('aria-live', 'polite');
      messageNode.setAttribute('aria-atomic', 'true');
      messageNode.style.flex = '1 1 auto';

      const close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('data-kosei-review-cancel-notice-close', 'true');
      close.setAttribute('aria-label', '中止のお知らせを閉じる');
      close.title = '閉じる';
      close.textContent = '×';
      close.style.flex = '0 0 auto';
      close.style.minWidth = '28px';
      close.style.minHeight = '28px';
      close.style.margin = '-4px -6px 0 0';
      close.style.padding = '0 6px';
      close.style.border = '1px solid transparent';
      close.style.borderRadius = '6px';
      close.style.background = 'transparent';
      close.style.color = 'inherit';
      close.style.font = 'inherit';
      close.style.fontSize = '18px';
      close.style.lineHeight = '1';
      close.style.cursor = 'pointer';
      close.addEventListener('click', hideNotice);

      notice.append(messageNode, close);
      notice.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.stopPropagation(); hideNotice(); }
      });
      document.body.appendChild(notice);
    }
    notice.style.borderColor = isError ? '#dc2626' : '#94a3b8';
    notice.style.display = 'flex';
    notice.hidden = false;
    // 作ったばかりの live region へ同時に書くと読み上げられないことがあるので、一呼吸おいて書く。
    // 待つ間に次のお知らせが来たら、新しい方を書く。
    if (created) {
      messageNode.textContent = '';
      setTimeout(() => { if (!notice.hidden) messageNode.textContent = latestNoticeMessage; }, 50);
    } else {
      messageNode.textContent = message;
    }
  }

  function decorateButtons() {
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(isReviewCancelButton);
    for (const button of buttons) {
      if (!button.matches(decoratedSelector)) {
        setCancelButtonState(button, 'ready');
      }
      ensureHint(button);
    }
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function koseiFetch(input, init) {
    const url = typeof input === 'string' ? input : String(input?.url || '');
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    const isCancel = method === 'POST' && /\/api\/review\/cancel(?:[?#]|$)/.test(url);

    // 新しい校正（リトライを含む）を始めたら、前回の中止のお知らせは消す。
    if (method === 'POST' && startJobPattern.test(url)) hideNotice();

    if (isCancel) {
      document.querySelectorAll(decoratedSelector).forEach(button => setCancelButtonState(button, 'cancelling'));
      showNotice('校正を中止しています。停止後は未取り込み結果を破棄し、そのままアプリを終了できます。');
    }

    try {
      const response = await nativeFetch(input, init);
      if (isCancel) {
        if (response.ok) {
          showNotice('校正の中止を受け付けました。処理の停止後は未取り込み結果を破棄し、そのまま終了できます。');
        } else {
          document.querySelectorAll(decoratedSelector).forEach(button => {
            button.disabled = false;
            setCancelButtonState(button, 'ready');
          });
          showNotice('校正を中止できませんでした。ログを確認して、もう一度お試しください。', true);
        }
      }
      return response;
    } catch (error) {
      if (isCancel) {
        document.querySelectorAll(decoratedSelector).forEach(button => {
          button.disabled = false;
          setCancelButtonState(button, 'ready');
        });
        showNotice('校正を中止できませんでした。アプリとの接続を確認してください。', true);
      }
      throw error;
    }
  };

  // DOM の変化のたびに同期で全ボタンを調べると、校正中の進捗更新や PDF 描画のたびに走って重い。
  // 変化はまとめて、次の描画の前（裏のタブでは短い待ちの後）に1回だけ調べる。
  let decorateScheduled = false;
  function runScheduledDecorate() {
    if (!decorateScheduled) return;
    decorateScheduled = false;
    decorateButtons();
  }
  function scheduleDecorate() {
    if (decorateScheduled) return;
    decorateScheduled = true;
    if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
      requestAnimationFrame(runScheduledDecorate);
    }
    // requestAnimationFrame は裏のタブでは止まるので、タイマーでも拾う（先に走った方だけが調べる）。
    setTimeout(runScheduledDecorate, 200);
  }
  const observer = new MutationObserver(scheduleDecorate);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', decorateButtons, { once: true });
  } else {
    decorateButtons();
  }
})();
