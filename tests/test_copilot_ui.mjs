import assert from "node:assert/strict";
import test from "node:test";
import { vueFixture } from "./vue-fixture.mjs";

const clone = value => JSON.parse(JSON.stringify(value));
const answer = { answer: "Read the handout.", sources: [{ id:"material:m1",recordId:"m1",kind:"material",title:"Handout",proof:"signed" }],
  suggestedTasks: [{title:"Review handout",date:"",priority:"normal",course:"Design"}] };
async function harness(t) {
  globalThis.document = { createElement: () => ({}) };
  const { load } = await vueFixture(t);
  const { createConversation } = await load("workspaceCopilot.js");
  const db = { revision:0,scope:"all",messages:[] }, calls = [], tasks = new Map();
  const hooks = {};
  let id = 0;
  async function request(path, opts = {}) {
    calls.push([path, opts.method || "GET"]);
    if (path.endsWith("/ask")) return hooks.ask ? hooks.ask(opts) : clone(answer);
    if (!opts.method) return clone(db);
    if (opts.body.revision !== db.revision) throw Object.assign(new Error("Stale"), {status:409});
    db.messages = opts.method === "DELETE" ? [] : clone(opts.body.messages);
    if (opts.body.scope) db.scope = opts.body.scope;
    ++db.revision;
    if (hooks.loseReply) { hooks.loseReply = false; throw new Error("Disconnected after commit"); }
    return clone(db);
  }
  const conversation = createConversation({ request, route:()=>"materials",language:()=>"zh",nextId:()=>String(++id),
    addTask:async (title,date,extra,key) => {tasks.set(key,{title,date,extra}); return true;},
    addSchedule:async (slot,key) => {tasks.set("sched:"+key,slot); return true;} });
  await conversation.load();
  return { ...conversation, db, calls, hooks, tasks };
}

test("chat persists verified chips and scopes, and retries an uncertain save without another inference", async t => {
  const c = await harness(t);
  await c.setScope("study");
  c.hooks.loseReply = true;
  await c.ask("Which handout?");
  assert.equal(c.model.failure,"save");
  assert.equal(c.db.messages.length,2);
  assert.equal(c.model.pending.reply.sources[0].proof,"signed");
  await c.retry();
  assert.equal(c.model.failure,"");
  assert.equal(c.model.pending,null);
  assert.equal(c.model.messages[0].scope,"study");
  assert.equal(c.calls.filter(([path])=>path.endsWith("/ask")).length,1);
  await c.addSuggestion(c.model.messages[1],0);
  await c.addSuggestion(c.model.messages[1],0);
  assert.equal(c.tasks.size,1);
  assert.match([...c.tasks.keys()][0],/^[a-f0-9]{32}$/);
  assert.ok(c.db.messages[1].suggestedTasks[0].added);
  await c.clear();
  assert.deepEqual(c.model.messages,[]);
  assert.equal(c.model.scope,"study");
});

test("a concurrent clear cannot resurrect a stale answer and stopping restores an editable question", async t => {
  const c = await harness(t);
  c.hooks.ask = async () => { c.db.revision++; return clone(answer); };
  await c.ask("First?");
  assert.equal(c.model.failure,"conflict");
  assert.deepEqual(c.db.messages,[]);
  c.hooks.ask = null;
  await c.retry();
  assert.equal(c.db.messages.length,2);
  assert.equal(c.db.messages[0].content,"First?");
  c.hooks.ask = ({signal}) => new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
  const waiting = c.ask("A new question?");
  assert.equal(c.model.busy,"ask");
  c.stop();
  await waiting;
  assert.equal(c.model.draft,"A new question?");
  assert.equal(c.model.pending,null);
  assert.equal(c.model.notice,"stopped");
  assert.equal(c.db.messages.length,2);
});

test("local scope limits content, preserves a bounded projection and rejects off-campus source links", async t => {
  globalThis.document = { createElement: () => ({}) };
  const { load } = await vueFixture(t);
  const { projectLocalContext, safeMaterialHref, suggestionTaskId } = await load("workspaceCopilot.js");
  const state={courses:[{id:"d",name:"Design",privateCredential:"secret"}],assignments:[],materials:[],mails:[
    {id:"f",subject:"Flagged",flagged:true,body:"x".repeat(2000)}, {id:"o",subject:"Ordinary",flagged:false}],
    completed:new Set(["a"]),saved:new Set(),events:[],canvasEvents:[],translations:{Design:{en:"Design",zh:"设计"}}};
  const study=projectLocalContext(state,[],"study"),life=projectLocalContext(state,[],"life");
  assert.equal(study.mails,undefined);
  assert.deepEqual(study.courses,[{id:"d",name:"Design"}]);
  assert.equal(study.translations.Design.zh,"设计");
  assert.equal(life.courses,undefined);
  assert.deepEqual(life.mails.map(m=>m.id),["f"]);
  assert.equal(life.mails[0].body.length,1200);
  const base="https://canvas.example.test";
  assert.equal(safeMaterialHref(base+"/courses/12/files/34",base),base+"/courses/12/files/34");
  for(const url of ["https://outside.test/courses/12/files/34","javascript:alert(1)",base+"/login","https://name@canvas.example.test/courses/12/files/34"]) {
    assert.equal(safeMaterialHref(url,base),"");
  }
  assert.equal(await suggestionTaskId("abc",0),await suggestionTaskId("abc",0));
  assert.notEqual(await suggestionTaskId("abc",0),await suggestionTaskId("abc",1));
});

test("copilot lets the user selectively add suggested timed schedule blocks and persists their scheduled state", async t => {
  const c = await harness(t);
  c.hooks.ask = async () => ({
    answer: "已为你定制雅思与 506 复习日程。",
    sources: [],
    suggestedTasks: [],
    suggestedSchedule: [
      { title: "雅思听力精听", date: "2026-12-01", start: "09:00", end: "10:30", course: "", note: "剑雅精听" },
      { title: "506 创业金融讲义梳理", date: "2026-12-01", start: "14:00", end: "16:00", course: "Design", note: "案例与估值" },
      { title: "晚间口语模考", date: "2026-12-01", start: "19:30", end: "20:30", course: "", note: "Part 2-3" }
    ]
  });
  await c.ask("我想学习雅思和备考506，帮我定制日程");
  const reply = c.model.messages[1];
  assert.equal(reply.suggestedSchedule.length, 3);
  await c.addScheduleSuggestions(reply, [0, 2]);
  assert.equal(c.model.notice, "scheduleAdded");
  assert.equal(c.model.lastScheduleDate, "2026-12-01");
  assert.deepEqual(c.db.messages[1].suggestedSchedule.map(s => !!s.added), [true, false, true]);
  const savedSlots = [...c.tasks.entries()].filter(([k]) => k.startsWith("sched:"));
  assert.equal(savedSlots.length, 2);
  await c.addScheduleSuggestions(c.model.messages[1], [0, 1]);
  assert.deepEqual(c.db.messages[1].suggestedSchedule.map(s => !!s.added), [true, true, true]);
});
