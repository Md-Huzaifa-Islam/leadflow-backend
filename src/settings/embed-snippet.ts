const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * A self-contained HTML form for a FORM intake source. Works as a plain form post, and
 * with JavaScript it submits via fetch (with an Idempotency-Key, so double clicks are safe)
 * and shows an inline confirmation.
 */
export function embedSnippet(endpoint: string, name: string): string {
  const id = `leadflow-${Math.abs([...endpoint].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)).toString(36)}`;
  return `<!-- LeadFlow form: ${escape(name)} -->
<form id="${id}" action="${escape(endpoint)}" method="POST" style="display:grid;gap:8px;max-width:420px;font:14px system-ui,sans-serif">
  <input name="email" type="email" placeholder="Work email" required>
  <input name="first_name" placeholder="First name">
  <input name="last_name" placeholder="Last name">
  <input name="company" placeholder="Company">
  <textarea name="message" rows="3" placeholder="How can we help?"></textarea>
  <button type="submit">Send</button>
  <p data-status role="status" aria-live="polite" style="margin:0"></p>
</form>
<script>
(function () {
  var form = document.getElementById(${JSON.stringify(id)});
  var key = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var status = form.querySelector('[data-status]');
    var data = Object.fromEntries(new FormData(form));
    status.textContent = 'Sending…';
    fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(data) })
      .then(function (r) { status.textContent = r.ok ? 'Thanks! We will be in touch shortly.' : 'Please check your details and try again.'; if (r.ok) form.reset(); })
      .catch(function () { status.textContent = 'Network error, please try again.'; });
  });
})();
</script>`;
}
