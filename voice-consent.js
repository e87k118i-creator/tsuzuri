export function voiceConnection(client, projectUrl) {
  const settings = document.getElementById('voice-settings');
  const status = document.getElementById('voice-status');
  const revoke = document.getElementById('voice-revoke');
  const dialog = document.getElementById('voice-consent');
  const consentStatus = document.getElementById('voice-consent-status');
  const allow = document.getElementById('voice-allow');
  const deny = document.getElementById('voice-deny');
  const params = new URL(location.href).searchParams;
  const consent = params.get('voice_connect') === '1';
  const fields = ['client_id', 'response_type', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];
  let generation = 0;

  async function request(endpoint, body) {
    const { data } = await client.auth.getSession();
    if (!data.session) throw new Error('Sign in required');
    const response = await fetch(projectUrl + '/functions/v1/tsuzuri-voice/' + endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + data.session.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
    });
    if (!response.ok) throw new Error('Connection request failed');
    return response.json();
  }

  async function loadStatus() {
    const started = ++generation;
    status.textContent = '接続状態を確認中…';
    revoke.hidden = true;
    try {
      const { connected } = await request('status');
      if (started !== generation) return;
      status.textContent = connected ? 'ChatGPTからの追記を許可しています。' : '接続されていません。';
      revoke.hidden = !connected;
    } catch {
      if (started === generation) status.textContent = '接続状態を取得できませんでした。';
    }
  }

  settings.addEventListener('toggle', () => { if (settings.open) loadStatus(); });
  revoke.addEventListener('click', async () => {
    revoke.disabled = true;
    try {
      await request('revoke');
      await loadStatus();
    } catch {
      status.textContent = '接続を解除できませんでした。もう一度お試しください。';
    } finally {
      revoke.disabled = false;
    }
  });

  async function respond(decision) {
    allow.disabled = true;
    deny.disabled = true;
    try {
      const payload = Object.fromEntries(fields.filter(key => params.has(key)).map(key => [key, params.get(key)]));
      const { redirect } = await request('consent', { ...payload, decision });
      if (new URL(redirect).origin !== 'https://chatgpt.com') throw new Error('Invalid callback');
      location.replace(redirect);
    } catch {
      consentStatus.textContent = '接続を続けられませんでした。ChatGPTで接続を開始し直してください。';
    } finally {
      allow.disabled = false;
      deny.disabled = false;
    }
  }

  allow.addEventListener('click', () => respond('approve'));
  deny.addEventListener('click', () => respond('deny'));
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    respond('deny');
  });

  return {
    sessionChanged(signedIn) {
      generation++;
      if (!signedIn) {
        settings.open = false;
        status.textContent = '';
        revoke.hidden = true;
        if (dialog.open) dialog.close();
      } else if (consent && !dialog.open) {
        dialog.showModal();
      }
    },
  };
}
