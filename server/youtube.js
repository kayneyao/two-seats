const ID = /^[\w-]{11}$/;

export function parseYouTubeId(input) {
  const text = String(input ?? '').trim();
  if (ID.test(text)) return text;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const [, first, second] = url.pathname.split('/');
    id = ['shorts', 'embed', 'live', 'v'].includes(first) ? second : url.searchParams.get('v');
  }
  return id && ID.test(id) ? id : null;
}

export async function youTubeTitle(id) {
  try {
    const watch = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${watch}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) return String((await res.json()).title).slice(0, 200);
  } catch {
    // The title is a nicety; the video still plays without it.
  }
  return 'YouTube video';
}
