(()=>{
 if(navigator.globalPrivacyControl||navigator.doNotTrack==='1'||window.top!==window.self)return
 const page=location.pathname.replace(/\/$/,'')||'/'
 if(!/^\/(?:blog(?:\/[a-z0-9-]+)?|[a-z-]+\.html)?$/.test(page))return
 const host=document.referrer?new URL(document.referrer).hostname:''
 let source=!host?'Direct':host===location.hostname?'Internal':/(^|\.)(chatgpt.com|perplexity.ai|claude.ai|gemini.google.com|copilot.microsoft.com)$/.test(host)?'AI':/(^|\.)(google\.[a-z.]+|bing.com|duckduckgo.com|search.yahoo.com)$/.test(host)?'Search':/(^|\.)(instagram.com|tiktok.com|facebook.com|reddit.com|t.co|x.com|youtube.com)$/.test(host)?'Social':'Other'
 let kind='view'
 try{
  const last=JSON.parse(sessionStorage.getItem('studio-visit')||'null')
  if(last&&Date.now()-last.time<1800000)source=last.source
  else kind='visit'
  sessionStorage.setItem('studio-visit',JSON.stringify({source,time:Date.now()}))
 }catch{}
 const send=kind=>fetch('/api/blog',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({page,kind,source}),keepalive:true,credentials:'omit',referrerPolicy:'no-referrer'}).catch(()=>{})
 send(kind)
 document.addEventListener('click',e=>{
  const a=e.target.closest('a[href]')
  if(location.pathname.replace(/\/$/,'')!==page&&location.pathname!=='/')return
  if(a&&['apps.apple.com','play.google.com'].includes(a.hostname))send('click')
 },true)
})()
