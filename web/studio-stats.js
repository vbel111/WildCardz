(()=>{
 if(navigator.globalPrivacyControl||navigator.doNotTrack==='1'||window.top!==window.self)return
 const page=location.pathname.replace(/\/$/,'')||'/'
 const id={'www.z-ai.tech':'G-0221KZHVQ1','jlio.app':'G-2XBQ5NFM7T','wildzcard.z-ai.tech':'G-6C8GRLZ8FV'}[location.hostname]
 if(!id&&!['wordz.z-ai.tech','kwikbudget.z-ai.tech'].includes(location.hostname))return
 const compare=['/choose-a-texting-tool.html','/sharing-options.html','/party-game-modes','/daily-vs-relax','/daily-vs-monthly'].includes(page)
 if(!compare&&page.endsWith('.html')&&page!='/index.html'&&!(location.hostname==='www.z-ai.tech'&&/^\/(flirty-replies|opening-lines|rizz-check|what-to-text-back|mixed-signals|relationship-texts)\.html$/.test(page)))return
 if(!compare&&!/^\/(?:blog(?:\/[a-z0-9-]+)?|[a-z-]+\.html)?$/.test(page))return
 const host=document.referrer?new URL(document.referrer).hostname:''
 const provider=[['chatgpt.com','ChatGPT'],['chat.openai.com','ChatGPT'],['gemini.google.com','Gemini'],['claude.ai','Claude'],['perplexity.ai','Perplexity'],['copilot.microsoft.com','Copilot']].find(([domain])=>host===domain||host.endsWith('.'+domain))?.[1]
 let source=provider||(!host?'Direct':host===location.hostname?'Internal':/(^|\.)(google\.[a-z.]+|bing.com|duckduckgo.com|search.yahoo.com)$/.test(host)?'Search':/(^|\.)(instagram.com|tiktok.com|facebook.com|reddit.com|t.co|x.com|youtube.com)$/.test(host)?'Social':'Other')
 let kind='view'
 try{
  const last=JSON.parse(sessionStorage.getItem('studio-visit')||'null')
  if(last&&Date.now()-last.time<1800000&&(!provider||provider===last.source))source=last.source
  else kind='visit'
  sessionStorage.setItem('studio-visit',JSON.stringify({source,time:Date.now()}))
 }catch{}
 const send=kind=>fetch(location.hostname==='kwikbudget.z-ai.tech'?'/api/blog/':'/api/blog',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({page,kind,source}),keepalive:true,credentials:'omit',referrerPolicy:'no-referrer'}).catch(()=>{})
 send(kind)
 document.addEventListener('click',e=>{
  const a=e.target.closest('a[href]')
  if(location.pathname.replace(/\/$/,'')!==page&&location.pathname!=='/')return
  if(a&&['apps.apple.com','play.google.com'].includes(a.hostname )){
   send('click')
   if(id&&active)tag('event','store_click',{store:a.hostname})
  }
 },true)
 if(!id)return
 const key='optional-analytics-v1'
 let active=false,choice=null
 try{choice=localStorage.getItem(key)}catch{}
 const tag=function(){window.dataLayer.push(arguments)}
 function enable(){
  if(active||(location.pathname.replace(/\/$/,'')||'/')!==page)return
  active=true
  window['ga-disable-'+id]=false
  window.dataLayer=window.dataLayer||[]
  tag('consent','default',{analytics_storage:'granted',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'})
  tag('js',new Date())
  tag('config',id,{send_page_view:false,allow_google_signals:false,allow_ad_personalization_signals:false,cookie_domain:location.hostname,page_location:location.origin+page,page_referrer:''})
  tag('event','page_view',{send_to:id})
  const script=document.createElement('script')
  script.async=true
  script.referrerPolicy='no-referrer'
  script.src='https://www.googletagmanager.com/gtag/js?id='+id
  document.head.append(script)
 }
 const container=document.createElement('div')
 const root=container.attachShadow({mode:'closed'})
 root.innerHTML=`<style>
 :host{all:initial;position:fixed;z-index:2147483646;left:12px;bottom:max(12px,env(safe-area-inset-bottom));font:14px/1.45 system-ui;color:#182033}
 section{box-sizing:border-box;width:min(410px,calc(100vw - 24px));padding:20px;background:white;border:1px solid #dde1eb;border-radius:18px;box-shadow:0 8px 40px #0002}
 p{margin:7px 0 14px}button{font:600 13px system-ui;border:1px solid #d2d7e2;background:#f4f6fb;color:#20283b;cursor:pointer;border-radius:12px;padding:10px}
 strong{font-size:17px;letter-spacing:-.03em}div button{background:#171622;color:white;border:0}button:hover{opacity:.82}div{display:flex;gap:8px}div button{flex:1}#settings{font-size:11px;padding:6px 10px}
 </style><button id="settings">🍪 Cookies</button>
 <section aria-label="Cookie preferences"><strong>🍪 Cookie preferences</strong><p>We count visits and clicks in aggregate. Can we also use Google Analytics cookies to see how you use this site? Change your choice anytime.</p><div><button>Reject optional</button><button>Accept cookies</button></div></section>`
 const [settings,no,yes]=root.querySelectorAll('button')
 const box=root.querySelector('section')
 function display(open){settings.hidden=open;box.hidden=!open}
 settings.onclick=()=>{display(true);no.focus()}
 function choose(value){
  try{localStorage.setItem(key,value)}catch{}
  display(false)
  settings.focus()
  if(value==='yes')enable()
  else{
   window['ga-disable-'+id]=true
   for(const name of ['_ga','_ga_'+id.slice(2)]){
    for(const domain of ['', '; Domain='+location.hostname])document.cookie=name+'=; Max-Age=0; Path=/'+domain
   }
   if(active)location.reload()
  }
 }
 yes.onclick=()=>choose('yes')
 no.onclick=()=>choose('no')
 display(!choice)
 document.body.append(container)
 if(choice==='yes')enable()
})()
