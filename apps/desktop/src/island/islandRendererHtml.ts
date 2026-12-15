import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function islandRendererHtml(): string {
  const copy = {
    title: m(msg("Dynamic Island")),
    waitingForFeeds: m(msg("Idle")),
    noActiveFeeds: m(msg("No active agent sessions yet.")),
    running: m(msg("active")),
    waiting: m(msg("waiting")),
    idle: m(msg("Idle")),
    permissionRequest: m(msg("Permission Request")),
    agentAsks: m(msg("Agent asks")),
    later: m(msg("Later")),
    jumpToApprove: m(msg("Jump to approve")),
    jumpToAnswer: m(msg("Jump to answer")),
    clickToJump: m(msg("Done, click to jump")),
    working: m(msg("Working…")),
    hide: m(msg("Hide Dynamic Island")),
    expand: m(msg("Expand Dynamic Island")),
    collapse: m(msg("Collapse Dynamic Island")),
  };
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:dark;--bg:#050506;--card:rgba(255,255,255,.04);--card-hover:rgba(255,255,255,.075);--code-bg:rgba(255,255,255,.035);--border:rgba(255,255,255,.10);--border-subtle:rgba(255,255,255,.06);--fg:#f5f5f5;--muted:#a3a3a3;--subtle:#6b6b70;--badge-bg:rgba(255,255,255,.09);--btn-primary-bg:#f5f5f5;--btn-primary-fg:#09090b;--btn-secondary-bg:rgba(255,255,255,.07);--btn-secondary-fg:#d4d4d8;--success:#34d399;--warning:#fbbf24;--error:#f87171;--shadow:0 14px 36px -8px rgba(0,0,0,.85),0 2px 8px rgba(0,0,0,.6)}
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;color:var(--fg);font:12px/1.4 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.shell{width:100%;height:100%;padding:0 6px 8px}
.pill{height:100%;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--border);border-top:0;border-radius:0 0 16px 16px;background:var(--bg);box-shadow:var(--shadow);transition:border-radius 160ms cubic-bezier(.32,.72,0,1)}
.pill.expanded{border-radius:0 0 20px 20px}
.compact{height:30px;display:flex;align-items:center;gap:8px;padding:0 10px 0 12px;white-space:nowrap;overflow:hidden;cursor:pointer;user-select:none;flex-shrink:0}
.pill.expanded .compact{height:34px;border-bottom:1px solid var(--border-subtle);padding:0 8px 0 14px}
.status-orb{width:7px;height:7px;border-radius:99px;background:var(--subtle);flex-shrink:0}
.status-orb.working{background:var(--success);box-shadow:0 0 8px rgba(52,211,153,.55)}
.status-orb.attention{background:var(--warning);box-shadow:0 0 8px rgba(251,191,36,.55)}
.status-orb.error{background:var(--error);box-shadow:0 0 8px rgba(248,113,113,.55)}
.brand{display:none;align-items:center;color:var(--fg);opacity:.9;flex-shrink:0}
.brand svg{height:10px;width:auto;display:block}
.pill.expanded .brand{display:inline-flex}
.pill.expanded .compact-orb{display:none}
.hero{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;font:500 11.5px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--fg);letter-spacing:-.01em}
.hero.idle{color:var(--muted);font-family:inherit}
.count-pill{display:inline-flex;align-items:center;justify-content:center;min-width:19px;height:18px;padding:0 6px;border-radius:6px;background:var(--badge-bg);color:var(--muted);font:600 10.5px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;flex-shrink:0}
.count-pill.attention{background:rgba(251,191,36,.16);color:var(--warning)}
.count-pill.working{background:rgba(52,211,153,.14);color:var(--success)}
.actions{display:none;align-items:center;gap:2px;margin-left:auto;flex-shrink:0}
.pill.expanded .actions{display:inline-flex}
.pill.expanded .compact-count{display:none}
.icon-btn{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer;padding:0;transition:background-color 120ms ease,color 120ms ease}
.icon-btn:hover{background:var(--card-hover);color:var(--fg)}
.icon-btn svg{width:12px;height:12px;display:block}
.details{display:none;flex:1;min-height:0;flex-direction:column;overflow:hidden}
.pill.expanded .details{display:flex}
.body{flex:1;min-height:0;overflow:auto;padding:8px 10px}
.body::-webkit-scrollbar{width:4px}
.body::-webkit-scrollbar-thumb{background:var(--border);border-radius:99px}
.prompt-card{margin-bottom:8px;padding:10px 11px;border:1px solid rgba(251,191,36,.22);border-radius:11px;background:linear-gradient(180deg,rgba(251,191,36,.06),rgba(255,255,255,.02))}
.prompt-head{display:flex;align-items:center;gap:6px;margin-bottom:6px;font-size:11px;font-weight:600;color:var(--warning)}
.prompt-head .tag{margin-left:auto;padding:1px 6px;border-radius:5px;background:var(--badge-bg);color:var(--muted);font-size:10px;font-weight:500}
.prompt-title{font-size:12px;font-weight:600;color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:5px}
.prompt-code{padding:6px 8px;border:1px solid var(--border-subtle);border-radius:7px;background:var(--code-bg);font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:8px}
.prompt-actions{display:grid;grid-template-columns:1fr 1.35fr;gap:6px}
.btn{display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 10px;border-radius:7px;font-size:11px;font-weight:600;text-decoration:none;cursor:pointer;border:0;transition:opacity 120ms ease,background-color 120ms ease}
.btn-secondary{background:var(--btn-secondary-bg);color:var(--btn-secondary-fg)}
.btn-secondary:hover{background:rgba(255,255,255,.12)}
.btn-primary{background:var(--btn-primary-bg);color:var(--btn-primary-fg)}
.btn-primary:hover{opacity:.9}
.sessions{display:grid;gap:4px}
.session{display:flex;align-items:flex-start;gap:9px;padding:8px 9px;border:1px solid transparent;border-radius:9px;background:var(--card);color:var(--fg);text-decoration:none;transition:background-color 120ms ease,border-color 120ms ease}
.session:hover{background:var(--card-hover);border-color:var(--border-subtle)}
.session-dot{width:7px;height:7px;border-radius:99px;margin-top:5px;flex-shrink:0;background:var(--subtle)}
.session-dot.working{background:var(--success)}
.session-dot.approval,.session-dot.question{background:var(--warning)}
.session-dot.plan{background:#60a5fa}
.session-main{min-width:0;flex:1}
.session-top{display:flex;align-items:center;gap:6px}
.session-title{font-size:12px;font-weight:600;color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;letter-spacing:-.01em}
.session-badges{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.badge{padding:1px 5px;border-radius:4px;background:var(--badge-bg);color:var(--muted);font-size:10px;font-weight:500}
.age{font:500 10px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--subtle);font-variant-numeric:tabular-nums;flex-shrink:0}
.session-detail{margin-top:2px;font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.footer{display:flex;align-items:center;gap:8px;padding:6px 12px;border-top:1px solid var(--border-subtle);background:rgba(255,255,255,.015);overflow-x:auto;flex-shrink:0}
.footer:empty{display:none}
.q-chip{display:inline-flex;align-items:center;gap:5px;font:500 10.5px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.q-chip.warn{color:var(--warning)}
.q-chip.low{color:var(--error)}
.q-bar{width:22px;height:3px;border-radius:99px;background:rgba(255,255,255,.10);overflow:hidden;display:inline-block}
.q-fill{display:block;height:100%;border-radius:99px;background:var(--fg)}
.q-chip.warn .q-fill{background:var(--warning)}
.q-chip.low .q-fill{background:var(--error)}
.empty-state{padding:24px 12px;text-align:center;color:var(--subtle);font-size:11.5px}
</style></head><body><main class="shell"><section id="pill" class="pill">
<header class="compact" onclick="window.open('c3island://toggle')"><span id="orb" class="status-orb compact-orb"></span><span class="brand" aria-label="C3"><svg viewBox="15.5309 37 94.3941 56.96" xmlns="http://www.w3.org/2000/svg"><path d="M62.38 45.48C57.92 39.74 50.54 37 40.94 37C24.98 37 15.5309 48.33 15.5309 65C15.5309 81.68 24.62 93 40.94 93C50.47 93 57.87 90.12 62.62 84.28L53.06 77.04C50.23 80.53 46.27 82.4 41.06 82.4C32.4 82.4 28.4909 75.4 28.4909 65C28.4909 54.52 32.4 47.56 41.06 47.56C46.27 47.56 50.23 49.43 53.06 52.92L62.38 45.48Z" fill="currentColor"/><path d="M86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z" fill="currentColor"/></svg></span><div id="chips" class="hero idle">${escapeHtml(copy.waitingForFeeds)}</div><span id="count" class="count-pill compact-count">0</span><span class="actions"><button id="hide" class="icon-btn" title="${escapeHtml(copy.hide)}" aria-label="${escapeHtml(copy.hide)}" onclick="event.stopPropagation();window.open('c3island://hide')"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button><button id="toggle" class="icon-btn" aria-label="${escapeHtml(copy.expand)}" onclick="event.stopPropagation();window.open('c3island://toggle')"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 9.75L8 6.25l3.5 3.5"/></svg></button></span></header>
<div id="details" class="details"><div id="body" class="body"></div><footer id="footer" class="footer"></footer></div></section></main>
<script>
const escapeHtml=${escapeHtml.toString()};
const copy=${JSON.stringify(copy)};
const formatAge=(iso)=>{const ms=Date.now()-Date.parse(iso||"");if(!Number.isFinite(ms)||ms<0)return"now";const mins=Math.floor(ms/60000);if(mins<1)return"now";if(mins<60)return mins+"m";const hrs=Math.floor(mins/60);if(hrs<24)return hrs+"h";return Math.floor(hrs/24)+"d"};
if(typeof window.addEventListener==="function"){window.addEventListener("keydown",(e)=>{if(e.key==="Escape")window.open("c3island://collapse")})}
window.setIslandExpanded=(expanded)=>{const pill=document.getElementById("pill"),toggle=document.getElementById("toggle");
if(pill&&pill.classList)pill.classList.toggle("expanded",Boolean(expanded));
if(toggle&&toggle.setAttribute)toggle.setAttribute("aria-label",expanded?copy.collapse:copy.expand)};
window.updateIsland=(feeds)=>{const hero=document.getElementById("chips"),orb=document.getElementById("orb"),count=document.getElementById("count"),details=document.getElementById("details"),body=document.getElementById("body")||details,footer=document.getElementById("footer");
if(!Array.isArray(feeds)||feeds.length===0){if(orb)orb.className="status-orb compact-orb";if(hero){hero.className="hero idle";hero.innerHTML=escapeHtml(copy.waitingForFeeds)}if(count){count.className="count-pill compact-count";count.innerHTML="0"}body.innerHTML='<div class="empty-state">'+escapeHtml(copy.noActiveFeeds)+'</div>';if(footer)footer.innerHTML="";return}
const allAttention=[];const allSessions=[];const allQuotas=[];let totalRunning=0;
for(const feed of feeds){const focusUrl=feed.kind==="profile"&&feed.pid?'c3island://focus?pid='+feed.pid:'c3island://focus';totalRunning+=feed.runningCount||0;
for(const req of(feed.needsAttention||[])){allAttention.push({feed,req,target:req.url?'c3island://open?url='+encodeURIComponent(req.url):focusUrl})}
if(Array.isArray(feed.sessions)&&feed.sessions.length>0){for(const s of feed.sessions){allSessions.push({feed,session:s,target:s.url?'c3island://open?url='+encodeURIComponent(s.url):focusUrl})}}else{allSessions.push({feed,session:{id:feed.sourceId,title:feed.label,status:(feed.needsAttention||[]).length>0?"approval":feed.runningCount>0?"working":"done",provider:feed.kind==="profile"?undefined:"Feed",detail:feed.runningCount>0?feed.runningCount+" "+copy.running:copy.idle,updatedAt:feed.updatedAt},target:focusUrl})}
for(const q of(feed.quotas||[])){allQuotas.push(q)}}
const rank={approval:0,question:0,working:1,plan:2,done:3};
allSessions.sort((a,b)=>(rank[a.session.status]??3)-(rank[b.session.status]??3));
const hasError=allAttention.some(x=>x.req.kind==="error");
const hasAttention=allAttention.length>0;
if(orb)orb.className="status-orb compact-orb "+(hasError?"error":hasAttention?"attention":totalRunning>0?"working":"");
const lead=hasAttention?allAttention[0].req.title:(allSessions[0]?allSessions[0].session.title:copy.waitingForFeeds);
if(hero){hero.className="hero"+(hasAttention||totalRunning>0||allSessions.length>0?"":" idle");hero.innerHTML=escapeHtml(lead)}
if(count){const badgeText=hasAttention?"!"+allAttention.length:String(totalRunning>0?totalRunning:allSessions.length);count.className="count-pill compact-count "+(hasAttention?"attention":totalRunning>0?"working":"");count.innerHTML=escapeHtml(badgeText)}
const promptHtml=hasAttention?(()=>{const top=allAttention[0];const isQuestion=top.req.kind==="question";return '<section class="prompt-card"><div class="prompt-head"><span class="status-orb '+(top.req.kind==="error"?'error':'attention')+'"></span><span>'+escapeHtml(isQuestion?copy.agentAsks:copy.permissionRequest)+'</span><span class="tag">'+escapeHtml(top.feed.label)+'</span></div><div class="prompt-title">'+escapeHtml(top.req.title)+'</div>'+(top.req.detail?'<div class="prompt-code">'+escapeHtml(top.req.detail)+'</div>':'')+'<div class="prompt-actions"><a class="btn btn-secondary" href="c3island://collapse" onclick="event.preventDefault();window.open(this.href)">'+escapeHtml(copy.later)+'</a><a class="btn btn-primary" href="'+top.target+'" onclick="event.preventDefault();window.open(this.href)">'+escapeHtml(isQuestion?copy.jumpToAnswer:copy.jumpToApprove)+'</a></div></section>'})():"";
const topAttentionId=hasAttention?allAttention[0].req.id:null;
const visibleSessions=topAttentionId&&allSessions.length>1?allSessions.filter(x=>x.session.id!==topAttentionId):allSessions;
const sessionsHtml='<div class="sessions">'+visibleSessions.slice(0,6).map(({feed,session,target})=>'<a class="session" href="'+target+'" onclick="event.preventDefault();window.open(this.href)"><span class="session-dot '+escapeHtml(session.status)+'"></span><span class="session-main"><span class="session-top"><span class="session-title">'+escapeHtml(session.title)+'</span><span class="session-badges">'+(session.provider?'<span class="badge">'+escapeHtml(session.provider)+'</span>':'')+'<span class="badge">'+escapeHtml(feed.label)+'</span></span><span class="age">'+escapeHtml(formatAge(session.updatedAt))+'</span></span><span class="session-detail">'+escapeHtml(session.detail||(session.status==="working"?copy.working:copy.clickToJump))+'</span></span></a>').join("")+'</div>';
body.innerHTML=promptHtml+sessionsHtml;
if(footer){footer.innerHTML=allQuotas.slice(0,4).map(q=>{const pct=Math.max(0,Math.min(100,q.remainingPercent));const cls=pct<=15?"low":pct<=40?"warn":"";return '<span class="q-chip '+cls+'"><span>'+escapeHtml(q.label)+'</span><span class="q-bar"><span class="q-fill" style="width:'+pct+'%"></span></span><span>'+Math.round(pct)+'%</span></span>'}).join("")}};
</script></body></html>`;
}
