import sharp from 'sharp'
import { normalize, mergeLive } from './catalog.ts'
import { buildAtlas } from './atlas.ts'
import { createBundle } from './bundle.ts'

export const demoTime=Date.parse('2026-12-12T14:15:00Z')/1000
const names=['พระจันทร์ครึ่งดวง','Cloud Nine','บ้านน้ำผึ้ง','Tide Observatory','Saffron','มุมเก้าอี้','Rain Library','ชานเมือง','Sky Garden','ทุ่งแสงดาว','River Arcade','ชากลางคืน']
const themes=[
  ['#192449','#835cdd','#ffc18c'],['#0b4249','#219599','#f7efa3'],
  ['#932958','#ff7469','#ffe69c'],['#082f5d','#1d81c1','#9af3fc'],
  ['#4b2240','#dd5e45','#ffdd67'],['#243a30','#3e8d71','#fcd299']
]
export function demoRows(){
  return names.map((name,i)=>{
    const id=100+i
    return {
      shop_info:{shop_id:id,shop_name:name,slug:'demo-'+id,description_mode:'custom',
        custom_description:'ร้านสมมติสำหรับสาธิตการใช้งาน · Fictional demo venue',
        is_archived:false,shop_logo_url:'demo:logo/'+i,shop_promote_url:i!==11?'demo:banner/'+i:null},
      is_open:i%4===0,occupants:i%4===0?12+i:0,
      locations:[{location_name:'Demo District '+(1+i%3)},...(i===1?[{location_name:'Demo Annex'}]:[])],
      tags:[{tag_name:['Music','Cafe','Art','Lounge'][i%4]},{tag_name:['เพลงสด','คาเฟ่','ศิลปะ','พักผ่อน'][i%4]}],
      schedules:i===11?[]:[{
        is_active:true,schedule_type:'WEEKLY',schedule_value:'Saturday',
        open_time:['20:00','21:45','16:00','23:00'][i%4],close_time:i%4===2?'19:00':'02:00'
      },{is_active:true,schedule_type:'WEEKLY',
        schedule_value:['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday'][i%6],open_time:'20:00',close_time:'23:00'}]
    }
  })
}
export async function demoImage(url:string){
  const [kind,index]=url.split('/'),i=Number(index)
  const [a,b,c]=themes[i%themes.length]
  const x=kind==='demo:logo'?256:105+(i*67)%306
  const y=68+i%3*19
  const stars=Array.from({length:36},(_,n)=>'<circle fill="white" opacity=".65" cx="'+
    (n*313+i*19)%512+'" cy="'+(n*n*37+3*i)%170+'" r="'+(n%4===0?1.9:0.9)+'"/>').join('')
  const layers=Array.from({length:4},(_,n)=>{
    const ps=Array.from({length:14},(_,j)=>(j*40)+','+Math.round(142+n*27+Math.sin(i+n+j*.8)*18)).join(' ')
    return '<polygon fill="'+a+'" opacity="'+(.35+.19*n)+'" points="0,256 '+ps+' 512,256"/>'
  }).join('')
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="512" height="256"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop stop-color="'+a+'"/><stop offset=".7" stop-color="'+b+'"/><stop offset="1" stop-color="'+c+'"/></linearGradient></defs><rect width="512" height="256" fill="url(#sky)"/>'+stars+'<circle cx="'+x+'" cy="'+y+'" r="49" fill="'+c+'"/><circle cx="'+x+'" cy="'+y+'" r="65" stroke="'+c+'" fill="none" opacity=".45"/>'+layers+'</svg>'
  const src=sharp(Buffer.from(svg))
  if(kind==='demo:logo')src.extract({left:128,top:0,width:256,height:256})
  const body=i%2?await src.png().toBuffer():await src.webp().toBuffer()
  return {status:200,body}
}
export async function fixture(now=demoTime){
  const sources=normalize(demoRows(),now)
  mergeLive(sources,{updated_at:now*1000,open_shops:{
    '100':{shop_id:100,is_open:true,occupants:14,updated_at:now}
  }},now)
  const {atlas}=await buildAtlas(sources,now,demoImage)
  return createBundle(sources,atlas,now,now)
}
