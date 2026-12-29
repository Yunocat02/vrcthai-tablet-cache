// Health check run by .github/workflows/watchdog.yml after every refresh run. It reads only public
// files and run metadata, never touches shop data, and keeps one alert issue in step with
// what it finds: opened when something needs attention, closed once everything is healthy.
const PAGES='https://yunocat02.github.io/vrcthai-tablet-cache/manifest.json'
const MARKER='<!-- vrcth-watchdog -->'
const BOT='github-actions[bot]'
const WORKFLOW='pages.yml'
const MIN=60, DAY=86400
// Responses from GitHub, read field by field below.
const json=(res:Response):Promise<any>=>res.json()

// byWatchdog: a backup run this watchdog started. It never proves the regular trigger works.
export type Run={created:number,status:string,conclusion:string|null,url:string,byWatchdog?:boolean,code?:string}
export type Health={
  now:number
  // Unix seconds from the served manifest, or a short error code.
  pages:{catalogCheckedAt:number}|string
  // Omitted when no Gist is configured.
  gist?:{statusCheckedAt:number}|string
  // Unix seconds, or undefined when the token has no expiry or none was checked.
  tokenExpires?:number
  runs:Run[]
}
const age=(now:number,t:number)=>Math.round((now-t)/MIN)+' min'

// Tablets show Stale when the shop list or the status is 15 minutes old. Runs come every
// 6 minutes, so 20 minutes means about three missed runs: a real outage, not a blip.
const STALE=20*MIN
export function assess(h:Health){
  const problems:string[]=[]
  let dispatch=false
  if(typeof h.pages==='string')problems.push('The Pages manifest could not be read ('+h.pages+').')
  else if(h.now-h.pages.catalogCheckedAt>STALE)
    problems.push('The Pages shop list is '+age(h.now,h.pages.catalogCheckedAt)+' old. Tablets show Stale after 15 min.')
  if(typeof h.gist==='string'){
    problems.push(/HTTP_40[13]/.test(h.gist)?'The GIST_TOKEN secret was refused ('+h.gist+'). It may have expired. Make a new token and update the secret.'
      :'The Gist could not be read ('+h.gist+').')
  }else if(h.gist&&h.now-h.gist.statusCheckedAt>STALE)
    problems.push('The Gist status is '+age(h.now,h.gist.statusCheckedAt)+' old. Live open/closed status is not updating.')
  if(h.tokenExpires!==undefined&&h.tokenExpires-h.now<14*DAY){
    const days=Math.max(0,Math.floor((h.tokenExpires-h.now)/DAY))
    problems.push('The GIST_TOKEN secret expires on '+new Date(h.tokenExpires*1000).toISOString().slice(0,10)+
      ' ('+days+' days left). Make a new token and update the secret before then.')
  }
  const latest=h.runs.find(r=>!r.byWatchdog)
  if(!latest||h.now-latest.created>20*MIN){
    problems.push((latest?'The Cloudflare trigger has not started a refresh run for '+age(h.now,latest.created)
      :'No refresh run from the Cloudflare trigger was found')+'. The watchdog starts one every 15 minutes as a backup.')
    dispatch=true
  }
  // A queued run replaced by a newer one ends as cancelled: it neither passed nor failed.
  const done=h.runs.filter(r=>r.status==='completed'&&['success','failure','timed_out'].includes(r.conclusion??'')).slice(0,3)
  if(done.length===3&&done.every(r=>r.conclusion!=='success'))
    problems.push('The last 3 refresh runs failed'+(done[0].code?' (latest error: '+done[0].code+')':'')+'. Latest: '+done[0].url)
  return {problems,dispatch}
}
export function issueBody(problems:string[],now:number,runUrl:string){
  return [MARKER,'The watchdog found problems with the tablet mirror at '+new Date(now*1000).toISOString().replace('.000','')+':','',
    ...problems.map(p=>'- '+p),'',
    'Checked by '+runUrl+'. This issue closes itself when everything is healthy again.'].join('\n')
}

async function main(){
  const e=process.env
  const repo=e.GITHUB_REPOSITORY||'Yunocat02/vrcthai-tablet-cache'
  const dry=e.DRY_RUN==='1'
  // token: the workflow token by default; null sends no credentials.
  const api=async(path:string,init:RequestInit={},token:string|null|undefined=e.GITHUB_TOKEN)=>{
    const res=await fetch('https://api.github.com'+path,{...init,signal:AbortSignal.timeout(20_000),headers:{
      Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'vrcth-watchdog',
      ...(token?{Authorization:'Bearer '+token}:{}),...init.headers}})
    if(!res.ok)throw new Error('HTTP_'+res.status)
    return res
  }
  const now=Math.floor(Date.now()/1000)
  const code=(error:unknown)=>error instanceof Error&&/^[A-Z0-9_]{1,40}$/.test(error.message)?error.message:'FETCH_FAILED'
  let pages:Health['pages']
  try{
    const res=await fetch(PAGES+'?watchdog='+now,{signal:AbortSignal.timeout(20_000)})
    if(!res.ok)throw new Error('HTTP_'+res.status)
    const m=await json(res)
    pages=Number.isSafeInteger(m.catalogCheckedAt)?{catalogCheckedAt:m.catalogCheckedAt}:'BAD_MANIFEST'
  }catch(error){pages=code(error)}
  let gist:Health['gist'],tokenExpires:number|undefined
  if(e.GIST_ID&&/^[0-9a-f]{20,40}$/.test(e.GIST_ID)){
    try{
      // Read with GIST_TOKEN, so a refused or expiring token shows up here. Without it, read
      // anonymously and skip the expiry check: the workflow token's own expiry means nothing.
      const res=await api('/gists/'+e.GIST_ID,{},e.GIST_TOKEN||null)
      const expiry=e.GIST_TOKEN?res.headers.get('github-authentication-token-expiration'):null
      if(expiry&&Number.isFinite(Date.parse(expiry.replace(' UTC','Z').replace(' ','T'))))
        tokenExpires=Math.floor(Date.parse(expiry.replace(' UTC','Z').replace(' ','T'))/1000)
      const status=JSON.parse((await json(res)).files['status.json'].content)
      gist=Number.isSafeInteger(status.statusCheckedAt)?{statusCheckedAt:status.statusCheckedAt}:'BAD_STATUS'
    }catch(error){gist=code(error)}
  }
  const list=await json(await api('/repos/'+repo+'/actions/workflows/'+WORKFLOW+'/runs?per_page=20'))
  const runs:Run[]=list.workflow_runs.map((r:any)=>({created:Math.floor(Date.parse(r.created_at)/1000),
    status:r.status,conclusion:r.conclusion,url:r.html_url,byWatchdog:(r.triggering_actor??r.actor)?.login===BOT}))
  const failed=list.workflow_runs.find((r:any)=>r.status==='completed'&&['success','failure','timed_out'].includes(r.conclusion))
  if(failed&&failed.conclusion!=='success'){
    // The sync step prints its error code as an annotation title.
    try{
      const jobs=await json(await api('/repos/'+repo+'/actions/runs/'+failed.id+'/jobs'))
      for(const job of jobs.jobs.filter((j:any)=>j.conclusion==='failure')){
        const notes=await json(await api('/repos/'+repo+'/check-runs/'+job.id+'/annotations'))
        const hit=notes.find((n:any)=>n.annotation_level==='failure'&&/^[A-Z0-9_]{1,64}$/.test(n.title??''))
        if(hit){runs.find(r=>r.url===failed.html_url)!.code=hit.title;break}
      }
    }catch{}
  }
  const {problems,dispatch}=assess({now,pages,gist,tokenExpires,runs})
  const runUrl=(e.GITHUB_SERVER_URL||'https://github.com')+'/'+repo+'/actions/runs/'+(e.GITHUB_RUN_ID||'0')
  console.log(JSON.stringify({pages,gist,tokenExpires,latestRun:runs[0]?.created,problems,dispatch}))
  for(const p of problems)console.log('::warning title=WATCHDOG::'+p)
  if(dry)return
  if(dispatch)await api('/repos/'+repo+'/actions/workflows/'+WORKFLOW+'/dispatches',{method:'POST',body:JSON.stringify({ref:'main'})})
  // The most recently updated alert issue, open or closed, found by author and marker.
  const recent=await json(await api('/repos/'+repo+'/issues?state=all&sort=updated&direction=desc&per_page=50'))
  const last=recent.find((i:any)=>!i.pull_request&&i.user?.login===BOT&&typeof i.body==='string'&&i.body.startsWith(MARKER))
  const issue=last?.state==='open'?last:undefined
  if(problems.length){
    const body=issueBody(problems,now,runUrl)
    if(issue)await api('/repos/'+repo+'/issues/'+issue.number,{method:'PATCH',body:JSON.stringify({body})})
    // Reopen an alert closed in the last day rather than starting a new issue each time.
    else if(last&&now-Date.parse(last.closed_at)/1000<DAY)
      await api('/repos/'+repo+'/issues/'+last.number,{method:'PATCH',body:JSON.stringify({body,state:'open'})})
    else await api('/repos/'+repo+'/issues',{method:'POST',body:JSON.stringify({title:'Tablet mirror needs attention',body})})
  }else if(issue){
    await api('/repos/'+repo+'/issues/'+issue.number+'/comments',{method:'POST',body:JSON.stringify({body:'Healthy again at '+new Date(now*1000).toISOString().replace('.000','')+'. Closing.'})})
    await api('/repos/'+repo+'/issues/'+issue.number,{method:'PATCH',body:JSON.stringify({state:'closed',state_reason:'completed'})})
  }
}
if(import.meta.main)main().catch(error=>{
  console.error(error instanceof Error&&/^[A-Z0-9_]{1,40}$/.test(error.message)?error.message:'WATCHDOG_FAILED')
  process.exitCode=1
})
