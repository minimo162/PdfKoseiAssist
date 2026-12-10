"""Serve the minimal Copilot composer and reply DOM on loopback."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys

PAGE = b"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>Copilot</title>
<style>textarea {width:70vw;height:8em}</style></head><body><main>
<input type="file" id="upload-file-button" accept=".pdf,.txt" multiple>
<div id="chips" focusgroup="toolbar" aria-label="Attachments"></div>
<textarea id="m365-chat-editor-target-element" aria-label="Copilot message"></textarea>
<button id="send" aria-label="Send message" data-testid="send-button">Send</button>
<section id="answers"></section></main><script>
const input = document.querySelector('textarea');
const fileInput = document.querySelector('#upload-file-button');
const chips = document.querySelector('#chips');
fileInput.addEventListener('change', () => {
  for (const file of fileInput.files) {
    const chip = document.createElement('div');
    chip.className = 'fx-Attachment';
    const content = document.createElement('span');
    content.className = 'fx-Attachment__content';
    const label = document.createElement('span');
    label.textContent = file.name.replace(/\.[^.]+$/, '');
    content.append(label, label.cloneNode(true));
    const type = document.createElement('span');
    type.className = 'fx-Attachment__secondaryContent';
    type.textContent = /\.pdf$/i.test(file.name) ? 'PDF file' : 'Text file';
    chip.append(content, type);
    chips.append(chip);
  }
});
document.querySelector('#send').onclick = () => {
  if (!input.value.trim()) return;
  const prompt = input.value;
  input.value = '';
  chips.replaceChildren();
  fileInput.value = '';
  const marker = [...prompt.matchAll(/KOSEI_END[A-Za-z0-9_-]*/g)].at(-1)?.[0] || 'KOSEI_END';
  const packet = [...prompt.matchAll(/"packet_id"\\s*:\\s*"([^"]+)"/g)].at(-1)?.[1];
  const answer = {
    findings: [], checked_pages: [1], pages_checked: [1], no_findings_reason: 'Synthetic fixture',
    checked_page_summaries: [{page: 1, summary: 'Checked the synthetic observatory document.'}],
    page_checks: [{page: 1, status: 'checked'}],
  };
  if (packet && !/[<>]/.test(packet)) answer.packet_id = packet;
  const article = document.createElement('article');
  article.setAttribute('data-message-author-role', 'assistant');
  const reply = document.createElement('div');
  reply.setAttribute('data-testid', 'markdown-reply');
  reply.textContent = JSON.stringify(answer) + ' ' + marker;
  article.append(reply);
  document.querySelector('#answers').append(article);
};
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, *_args):
        pass


with HTTPServer(("127.0.0.1", 0), Handler) as server:
    Path(sys.argv[1]).write_text(str(server.server_port), encoding="ascii")
    server.serve_forever()
