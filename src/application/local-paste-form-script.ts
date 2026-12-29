// Included in the local page under its per-response CSP nonce.
export const PASTE_FORM_SCRIPT = `
document.querySelectorAll('form').forEach(form => {
  const keys = form.id === 'keys';
  const status = document.getElementById('form-status');
  let pending = false;

  function updateKeys(result) {
    for (const field of form.querySelectorAll('[data-field]:not(.saved)')) {
      const id = field.dataset.field;
      const error = field.querySelector('.error');
      error.textContent = result.errors[id] || '';
      error.hidden = !error.textContent;
      if (!result.saved[id]) continue;
      field.classList.add('saved');
      field.querySelector('.entry').remove();
      const receipt = document.createElement('span');
      receipt.className = 'ok';
      receipt.textContent = ' ✓ ' + result.saved[id];
      field.querySelector('.fieldname').append(receipt);
      const done = document.getElementById('donefields');
      done.append(field);
      done.parentElement.hidden = false;
      document.getElementById('donecount').textContent = done.children.length;
    }
    const bulk = form.querySelector('.uselocal');
    if (bulk) {
      for (const key of bulk.querySelectorAll('[data-source-key]')) {
        if (result.saved[key.dataset.sourceKey]) key.remove();
      }
      for (const group of bulk.querySelectorAll('.file-source')) {
        if (!group.querySelector('[data-source-key]')) group.remove();
      }
      const count = bulk.querySelectorAll('[data-source-key]').length;
      if (count < 2) bulk.remove();
      else {
        const button = bulk.querySelector('button');
        button.textContent = 'Save ' + count + ' file values';
        button.dataset.busy = 'Saving ' + count + ' file values…';
      }
    }
    const remaining = form.querySelectorAll('[data-field]:not(.saved)').length;
    if (remaining < 2) form.querySelector('.saveall')?.remove();
    return remaining;
  }

  // Implicit form submission otherwise picks the first (bulk) action in the form.
  if (keys) form.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || !event.target.matches('input[type=password]')) return;
    event.preventDefault();
    if (!pending) form.requestSubmit(event.target.closest('[data-field]').querySelector('[name=save]'));
  });

  form.addEventListener('submit', async event => {
    if (pending) { event.preventDefault(); return; }
    const button = event.submitter || (keys ? (form.querySelector('.saveall button') || form.querySelector('[name=save]')) : form.querySelector('button[type=submit]'));
    if (!button) { event.preventDefault(); return; }
    // Only send the selected values. Keep other drafts editable and on this computer.
    const data = new URLSearchParams();
    const savingInputs = [];
    if (keys) {
      event.preventDefault();
      data.set('nonce', form.elements.namedItem('nonce').value);
      data.set(button.name, button.value);
      for (const field of form.querySelectorAll('[data-field]:not(.saved)')) {
        const input = field.querySelector('input[type=password]');
        const selected = button.value === '*' ? (button.name === 'fromfile'
          ? field.querySelector('[name=fromfile]') : input.value.trim()) : field.dataset.field === button.value;
        if (!selected) continue;
        if (button.name === 'save') data.set(input.name, input.value);
        input.readOnly = true;
        savingInputs.push(input);
      }
    } else {
      // Native submissions omit disabled controls. Keep the clicked confirmation only.
      if (event.submitter?.name === 'copy') {
        form.addEventListener('formdata', e => e.formData.set(button.name, button.value), { once: true });
      }
      for (const input of form.querySelectorAll('input[type=password]')) {
        input.readOnly = true;
        savingInputs.push(input);
      }
    }
    pending = true;
    const label = button.textContent;
    const controls = [...form.querySelectorAll('button[type=submit]:enabled')];
    const progress = button.dataset.busy || 'Saving…';
    controls.forEach(control => { control.disabled = true; });
    button.textContent = progress;
    button.setAttribute('aria-busy', 'true');
    status.textContent = progress;
    form.setAttribute('aria-busy', 'true');

    function unlock() {
      pending = false;
      form.removeAttribute('aria-busy');
      button.textContent = label;
      button.removeAttribute('aria-busy');
      savingInputs.forEach(input => { input.readOnly = false; });
      controls.forEach(control => { control.disabled = false; });
    }
    if (!keys) {
      // A cached form can be restored when the user navigates back.
      window.addEventListener('pageshow', () => { unlock(); status.textContent = ''; }, { once: true });
      return;
    }

    let navigate = false;
    let result;
    try {
      const reply = await fetch(form.action, { method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-hv-fetch': '1' },
        body: data });
      result = await reply.json();
      if (result.finished) { navigate = true; location.reload(); return; }
      if (!result.saved || !result.errors) throw new Error();
      if (!reply.ok && !result.message && !Object.values(result.errors).some(Boolean)) {
        result.message = 'Could not save this value. Reload to check the current keys before trying again.';
      }
    } catch {
      const error = document.getElementById('save-error');
      error.textContent = 'Could not confirm this save. Check the result with your agent before trying again.';
      error.hidden = false;
      status.textContent = '';
    } finally {
      if (!navigate) unlock();
    }
    if (!result || navigate || !result.saved || !result.errors) return;
    const remaining = updateKeys(result);
    const error = document.getElementById('save-error');
    error.textContent = result.message || '';
    error.hidden = !error.textContent;
    status.textContent = remaining + (remaining === 1 ? ' key left.' : ' keys left.');
    if (document.activeElement === document.body) {
      const next = button.isConnected ? button : form.querySelector('[data-field]:not(.saved) input[type=password]');
      next?.focus({ preventScroll: true });
    }
  });
});
`;
