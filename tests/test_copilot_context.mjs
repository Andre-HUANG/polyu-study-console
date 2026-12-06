import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildCopilotContext } from "../server/copilot-context.mjs";
import { createPrivateSources } from "../server/private-sources.mjs";

const school = "https://canvas.example.test", asOf = Date.parse("2026-11-30T19:30:00Z");
const date = "2026-12-01";
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "polyflow-context-"));
  t.after(() => rm(directory, { recursive:true, force:true }));
  const put = (name, data) => writeFile(join(directory,name), JSON.stringify(data));
  return { directory, put, build: options => buildCopilotContext({ directory, canvasBaseUrl:school, now:asOf, ...options }) };
}

test("a Chinese course/material question ranks a translated course, module and matching material above unrelated results", async t => {
  const { build, put } = await setup(t);
  const finance = "ENTREPRENEURIAL FINANCE", studio = "STUDIO METHODS";
  await put("translations.json", { [finance]:{zh:"创业金融与法律", en:finance}, "Workshop notes":{zh:"工作坊讲义", en:"Workshop notes"},
    Introduction:{zh:"导论",en:"Introduction"} });
  const context = { courses:[{id:"10",name:studio},{id:"12",name:finance}],
    assignments:[{id:"a",courseId:"12",course:finance,title:"Presentation",submissionState:"unknown"},{id:"b",courseId:"12",course:finance,title:"Paper",submissionState:"graded"}],
    materials:[{id:"m2",courseId:"10",course:studio,title:"Lecture handouts"},{
      id:"m1", courseId:"12", course:finance, title:"Workshop notes", type:"PDF", meta:"Introduction · Canvas",
      source:school+"/courses/12/files/61?verifier=secret#copy"
    }], saved:["m1"], completed:["a"] };
  const { overview, records, sources } = await build({question:"创业金融有哪些课件和讲义？",scope:"study",context,language:"zh"});
  assert.deepEqual(overview.counts,{courses:2,assignments:2,materials:2});
  assert.equal(overview.today,date);
  assert.equal(records[0].id,"material:m1");
  assert.equal(records[0].moduleZh,"导论");
  assert.equal(records[0].saved,true);
  assert.equal(records.find(r=>r.id==="course:12").openAssignments,0);
  assert.equal(records.find(r=>r.id==="assignment:a").submissionState,"unknown");
  assert.equal(records.find(r=>r.id==="assignment:a").manuallyCompleted,true);
  assert.deepEqual(sources[0],{id:"material:m1",kind:"material",title:"工作坊讲义",subtitle:"创业金融与法律 · 导论",
    course:"创业金融与法律",recordId:"m1",route:"materials",courseId:"12",href:school+"/courses/12/files/61"});
  assert.ok(!JSON.stringify({records,sources}).includes("verifier"));
});

test("private scopes only project eligible sources, ignore UI substitutions and keep provider entity IDs apart", async t => {
  const {build, put} = await setup(t);
  await put("personal-tasks.json",{tasks:[{id:"1",title:"Personal appointment",date,done:false}]});
  await put("mail-reader.json",{revision:2,mails:[{id:"1",title:"Reader mail",preview:"Important snippet"}],
    results:[{id:"1",summary:"A reader summary", action:"Follow up"}]});
  const snapshot = { courses:[{id:"1",name:"Campus history"}], assignments:[], materials:[],
    events:[{id:"1",start:"2026-11-30T18:30:00Z",title:"Class event"}] };
  const outlook = {mails:[{id:"1",subject:"Inbox mail",flagged:true},{id:"4",subject:"Not flagged"}],events:[{id:"1",title:"Inbox event",start:date}]};
  const calls = [];
  const options = {privateMode:true, question:"What is on my workspace?", readSnapshot: async key => {
    calls.push(key);return key==="canvas"?snapshot:outlook;
  },context:{courses:[{id:"fake",name:"Injected client account"}],saved:["fake"]}};
  const study = await build({...options,scope:"study"});
  assert.deepEqual(calls,["canvas"]);
  assert.deepEqual(study.sources.map(s=>s.id),["course:1"]);
  assert.ok(!JSON.stringify(study).includes("appointment"));
  assert.ok(!JSON.stringify(study).includes("Injected"));
  const life = await build({...options,scope:"life"});
  assert.deepEqual(life.overview.counts,{personalTasks:1,events:2,mails:1});
  assert.ok(!JSON.stringify(life).includes("Campus history"));
  assert.ok(!JSON.stringify(life).includes("Not flagged"));
  assert.equal(life.sources.find(s=>s.id==="event:canvas:1").date,date);
  assert.ok(!JSON.stringify(life).includes("A reader summary"));
  assert.ok(life.sources.some(s=>s.id==="mail:inbox:1" && s.route==="inbox" && s.recordId==="1"));
  assert.ok(!life.sources.some(source => source.title === "Reader mail"));
  const page = await build({...options, scope:"page",currentRoute:"materials",question:"What do I have?"});
  assert.equal(page.records[0].kind,"course");
});

test("the UTF-8 context budget is respected with multilingual records and malicious material addresses are omitted", async t => {
  const {build} = await setup(t);
  const paths = ["https://other.example.test/courses/12/files/1",school+"/courses/13/files/1",
    school+"/courses/12/pages/a%252fb","https://x:y@canvas.example.test/courses/12/files/3",
    school+"/logout",school+"/courses/12/files/14"];
  const context = { materials:paths.map((source,i)=>({source,id:String(i),title:"帮我".repeat(100),courseId:"12"})) };
  const all = await build({context,scope:"study",question:"资料",budget:90000});
  assert.deepEqual(all.sources.map(s=>Boolean(s.href)),[false,false,false,false,false,true]);
  const limited = await build({context,scope:"study",question:"资料",budget:1800});
  assert.ok(limited.records.length>0 && limited.records.length<6);
  assert.ok(Buffer.byteLength(JSON.stringify({overview:limited.overview,records:limited.records}))<=1800);
  assert.deepEqual(limited.sources.map(s=>s.id),limited.records.map(r=>r.id));
});

test("read-only provider resolution respects browser visibility, calendar joins, token cache identity, and device fallback", async t => {
  const {directory,put} = await setup(t);
  const token="synthetic-token";
  const status = createPrivateSources({directory,origin:"https://app.example.test",canvasBaseUrl:school,
    browserSocket:"/tmp/disabled-test-socket", canvasToken:token, getKey:() => assert.fail("Unexpected credential decryption"),
    fetchCanvasToken:()=>assert.fail("Unexpected external refresh")});
  const device = async () => ({device:true});
  const cache={courses:[],materials:[{title:"Current authorized snapshot"}]};
  const tokenId=createHash("sha256").update(school+"\n"+token).digest("hex");
  await put("direct-canvas.json",{id:"old-token",data:{stale:true}});
  assert.equal(await status.cached("canvas",device),null);
  await put("direct-canvas.json",{id:tokenId,data:cache});
  assert.deepEqual(await status.cached("canvas",device),cache);
  await put("browser-canvas.json",{id:"browser",hideCached:true,data:{privateOldAccount:true}});
  assert.deepEqual(await status.cached("canvas",device),cache);
  const events=[{id:"1",title:"Current event"}];
  await put("canvas-calendar-connection.json",{id:"cal",data:{events}});
  await put("browser-canvas.json",{id:"browser",data:cache});
  assert.deepEqual(await status.cached("canvas",device),{...cache,events});
  assert.deepEqual(await status.cached("outlook",device),{device:true});
  await put("browser-outlook.json",{id:"mail",data:{mails:[]}});
  assert.deepEqual(await status.cached("outlook",device),{mails:[]});
  await status.disconnectBrowserMail();
  assert.deepEqual(await status.cached("outlook",device),{device:true});
});
