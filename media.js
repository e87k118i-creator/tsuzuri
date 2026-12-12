const PHOTO_LIMIT = 12 * 1024 * 1024;
const IMPORT_LIMIT = 90 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const photoAccept = PHOTO_TYPES.join(',');

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function label(text, input) {
  const field = element('label', text);
  field.append(input);
  return field;
}

async function imageForStorage(file) {
  if (!PHOTO_TYPES.includes(file.type)) throw new Error('JPEG、PNG、WebP、GIFの画像を選んでください。');
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error('画像ファイルを読み込めませんでした。');
  try {
    if (file.size <= PHOTO_LIMIT) return file;
    if (file.type === 'image/gif') throw new Error('GIFは12MB以下にしてください。');
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (!blob || blob.size > PHOTO_LIMIT) reject(new Error('画像を12MB以下に圧縮できませんでした。'));
        else resolve(blob);
      }, 'image/jpeg', 0.85);
    });
  } finally {
    bitmap.close();
  }
}

async function preparePhoto(file, caption = '') {
  if (typeof caption !== 'string' || caption.length > 300) throw new Error('写真の説明は300文字までです。');
  const blob = await imageForStorage(file);
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const sha = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return { blob, sha, caption };
}

async function readImport(file) {
  if (file.size > IMPORT_LIMIT) throw new Error('取り込みファイルが大きすぎます。');
  const batch = JSON.parse(await file.text());
  if (batch?.format !== 'tsuzuri-chat/v1' || !Array.isArray(batch.sections)
    || batch.sections.length < 1 || batch.sections.length > 12) {
    throw new Error('つづりの会話記録ファイルを選んでください。');
  }
  const ids = new Set();
  for (const section of batch.sections) {
    const date = new Date(section?.date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(section?.date) || !Number.isFinite(+date)
      || date.toISOString().slice(0, 10) !== section.date
      || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(section.importId)
      || ids.has(section.importId) || typeof section.heading !== 'string'
      || !section.heading.trim() || section.heading.length > 120 || typeof section.body !== 'string'
      || section.body.length > 20000 || !Array.isArray(section.images) || section.images.length > 12
      || (!section.body.trim() && !section.images.length)) {
      throw new Error('取り込みファイルの日付・見出し・記録データを確認してください。');
    }
    ids.add(section.importId);
    for (const image of section.images) {
      if (!PHOTO_TYPES.includes(image?.type) || typeof image.base64 !== 'string'
        || typeof image.caption !== 'string' || image.caption.length > 300) {
        throw new Error('取り込みファイルの写真データを確認してください。');
      }
    }
  }
  return batch.sections;
}

export function diaryMedia(client, activeAccount) {
  const bucket = client.storage.from('tsuzuri-private');
  const urls = new Set();
  let generation = 0;

  async function rpc(name, args) {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data;
  }

  function checkAccount(owner) {
    if (!owner || owner !== activeAccount()) throw new Error('ログインし直してください。');
  }

  async function addSection(section, owner) {
    checkAccount(owner);
    return rpc('tsuzuri_add_section', {
      p_date: section.date, p_import_id: section.importId,
      p_heading: section.heading.trim(), p_body: section.body,
    });
  }

  async function savePhoto(sectionId, photo, order, owner) {
    checkAccount(owner);
    const path = await rpc('tsuzuri_reserve_image', {
      p_section: sectionId, p_sha: photo.sha, p_caption: photo.caption, p_order: order,
    });
    checkAccount(owner);
    const { error } = await bucket.upload(path, photo.blob, { upsert: false, contentType: photo.blob.type, cacheControl: '0' });
    if (!error) return;
    const existing = await bucket.exists(path);
    if (!existing.data) throw error;
  }

  async function importChat(file) {
    const owner = activeAccount();
    const sections = await readImport(file);
    for (const section of sections) {
      const photos = [];
      for (const image of section.images) {
        const blob = new Blob([Uint8Array.from(atob(image.base64), c => c.charCodeAt(0))], { type: image.type });
        photos.push(await preparePhoto(blob, image.caption));
      }
      const sectionId = await addSection(section, owner);
      for (const [index, photo] of photos.entries()) await savePhoto(sectionId, photo, index, owner);
    }
    return sections.at(-1).date;
  }

  function clear() {
    generation++;
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  }

  async function loadImage(path, image, placeholder) {
    const started = generation;
    try {
      const { data, error } = await bucket.download(path);
      if (error || !PHOTO_TYPES.includes(data?.type)) throw error ?? new Error('Unsupported image');
      if (started !== generation || !image.isConnected) return;
      const url = URL.createObjectURL(data);
      urls.add(url);
      image.src = url;
      image.hidden = false;
      placeholder.hidden = true;
    } catch {
      if (started === generation && image.isConnected) placeholder.textContent = '画像を読み込めませんでした。';
    }
  }

  function buildEditor(summary, fields, submitText, action, refresh) {
    const details = element('details', '', 'media-editor');
    details.append(element('summary', summary));
    const form = element('form');
    const submit = element('button', submitText);
    submit.type = 'submit';
    const status = element('p', '', 'media-status');
    status.setAttribute('role', 'status');
    form.append(...fields, submit, status);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      submit.disabled = true;
      status.textContent = '保存しています…';
      try {
        await action();
        refresh();
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : '保存できませんでした。もう一度お試しください。';
      } finally {
        submit.disabled = false;
      }
    });
    details.append(form);
    return details;
  }

  function imageCard(photo, refresh, zoom) {
    const owner = activeAccount();
    const figure = element('figure', '', 'diary-photo');
    const expand = element('button', '', 'photo-preview');
    expand.type = 'button';
    expand.setAttribute('aria-label', photo.caption ? photo.caption + 'を拡大' : '写真を拡大');
    const image = element('img');
    image.hidden = true;
    image.alt = photo.caption || '日記の写真';
    const placeholder = element('span', '画像を読み込み中…', 'empty');
    expand.append(image, placeholder);
    expand.addEventListener('click', () => { if (!image.hidden) zoom(image.src, photo.caption); });
    figure.append(expand);
    if (photo.caption) figure.append(element('figcaption', photo.caption));

    const caption = element('input');
    caption.maxLength = 300;
    caption.value = photo.caption;
    const editor = buildEditor('写真を管理', [label('説明文', caption)], '説明文を保存', async () => {
      checkAccount(owner);
      if (!await rpc('tsuzuri_caption_image', { p_image: photo.id, p_caption: caption.value.trim() })) {
        throw new Error('写真が見つかりませんでした。');
      }
    }, refresh);
    const remove = element('button', '写真を削除');
    remove.type = 'button';
    const removalStatus = element('p');
    removalStatus.setAttribute('role', 'status');
    remove.addEventListener('click', async () => {
      if (!window.confirm('この写真を日記から削除しますか？')) return;
      remove.disabled = true;
      try {
        checkAccount(owner);
        const { error } = await bucket.remove([photo.path]);
        if (error) throw error;
        checkAccount(owner);
        await rpc('tsuzuri_forget_image', { p_image: photo.id });
        refresh();
      } catch {
        removalStatus.textContent = '削除できませんでした。もう一度お試しください。';
      } finally {
        remove.disabled = false;
      }
    });
    editor.append(remove, removalStatus);
    figure.append(editor);
    return { figure, load: () => loadImage(photo.path, image, placeholder) };
  }

  function daySection(section, refresh, zoom) {
    const owner = activeAccount();
    const article = element('article', '', 'diary-section');
    article.append(element('h3', section.heading));
    if (section.body) article.append(element('p', section.body, 'entry-body'));
    const cards = section.images.map(photo => imageCard(photo, refresh, zoom));
    if (cards.length) {
      const photos = element('div', '', cards.length === 1 ? 'photo-grid one-photo' : 'photo-grid');
      photos.append(...cards.map(card => card.figure));
      article.append(photos);
    }
    const file = element('input');
    file.type = 'file';
    file.accept = photoAccept;
    file.required = true;
    const caption = element('input');
    caption.maxLength = 300;
    const order = section.images.reduce((last, photo) => Math.max(last, photo.display_order + 1), 0);
    article.append(buildEditor('写真を追加', [label('写真', file), label('説明文', caption)], '写真を保存', async () => {
      const photo = await preparePhoto(file.files[0], caption.value.trim());
      await savePhoto(section.id, photo, order, owner);
    }, refresh));
    return { article, load: () => cards.forEach(card => card.load()) };
  }

  function newSection(date, refresh) {
    const owner = activeAccount();
    const heading = element('input');
    heading.maxLength = 120;
    heading.required = true;
    const body = element('textarea');
    body.maxLength = 20000;
    body.rows = 4;
    const importId = crypto.randomUUID();
    return buildEditor('記録を追記', [label('小見出し', heading), label('本文', body)], '追記を保存', async () => {
      if (!heading.value.trim() || !body.value.trim()) throw new Error('小見出しと本文を入力してください。');
      await addSection({ date, heading: heading.value, body: body.value, importId }, owner);
    }, refresh);
  }

  return {
    clear, importChat, daySection, newSection,
    sections: date => rpc('tsuzuri_day_sections', { p_date: date }),
  };
}
