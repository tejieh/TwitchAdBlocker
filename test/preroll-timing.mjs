// Does a backup session's preroll clear by itself if we hold the session (and only poll occasionally)?
const rid=()=>Array.from({length:32},()=>'abcdefghijklmnopqrstuvwxyz0123456789'[Math.random()*36|0]).join('');
const ch = process.argv[2], pt = process.argv[3] || 'embed';
const gap = Number(process.argv[4] || 10);
const r = await fetch('https://gql.twitch.tv/gql',{method:'POST',headers:{'Client-ID':'kimne78kx3ncx6brgo4mv6wki5h1ko','X-Device-Id':rid()},body:JSON.stringify({operationName:'PlaybackAccessToken',variables:{isLive:true,login:ch,isVod:false,vodID:'',playerType:pt,platform:'web'},extensions:{persistedQuery:{version:1,sha256Hash:'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9'}}})});
const t = (await r.json()).data.streamPlaybackAccessToken;
const u = new URL(`https://usher.ttvnw.net/api/channel/hls/${ch}.m3u8`);
u.searchParams.set('sig', t.signature); u.searchParams.set('token', t.value); u.searchParams.set('allow_source','true'); u.searchParams.set('p', String(Math.random()*1e7|0));
const media = (await (await fetch(u)).text()).split('\n').find(l=>l.startsWith('https://'));
const t0 = Date.now();
for (let i = 0; i < 8; i++) {
  const txt = await (await fetch(media)).text();
  const ext = txt.split('\n').filter(l=>l.startsWith('#EXTINF'));
  console.log(((Date.now()-t0)/1000).toFixed(0)+'s', 'stitched='+txt.includes('stitched'), 'ad='+ext.filter(l=>!l.includes(',live')).length, 'live='+ext.filter(l=>l.includes(',live')).length);
  await new Promise(r=>setTimeout(r, gap*1000));
}
