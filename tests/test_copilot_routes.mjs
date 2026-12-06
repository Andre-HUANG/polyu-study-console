import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { basicAuthorization, startFixture } from "./http-fixture.mjs";

test("copilot routes enforce owner and origin, use the active snapshot, and preserve the conversation between clients", async t => {
  const origin = "https://workspace.example.test";
  const password = randomBytes(24).toString("hex");
  const auth = basicAuthorization("polyflow", password);
  const site = await startFixture({ env: { POLYFLOW_PRIVATE_SERVER:"1", POLYFLOW_PUBLIC_ORIGIN:origin,
    POLYFLOW_OWNER_PASSWORD:password, DEEPSEEK_MOCK:"1" } });
  t.after(site.close);
  const dir = join(site.directory, ".data/private");
  await mkdir(dir, {recursive:true});
  await writeFile(join(dir,"canvas.json"), JSON.stringify({ courses:[{id:"8",name:"Design Research"}],
    assignments:[{id:"a1",courseId:"8",course:"Design Research",title:"Study plan",submissionState:"unknown"}],
    materials:[{id:"m1",courseId:"8",course:"Design Research",title:"Interview guide",source:"https://canvas.example.edu/courses/8/files/12"}] }));
  const endpoint = site.address + "/api/copilot/";
  const headers = { Authorization:auth, Origin:origin, "Content-Type":"application/json" };
  const ask = { question:"设计研究的课程、作业和课件概况？", scope:"study", currentRoute:"materials", language:"zh",
    context:{ courses:[{id:"injected",name:"Foreign course"}] } };
  const post = (url, body, supplied=headers, method="POST") => fetch(endpoint+url, {method,headers:supplied,body:JSON.stringify(body)});
  for (const path of ["state","ask"]) assert.equal((await fetch(endpoint+path)).status,401);
  assert.equal((await post("ask",ask,{...headers,Origin:"https://other.example.test"})).status,403);
  const initial = await (await fetch(endpoint+"state",{headers})).json();
  assert.deepEqual(initial,{revision:0,scope:"all",messages:[]});
  const answer = await post("ask",ask);
  assert.equal(answer.status,200);
  const {answer:content,sources,suggestedTasks} = await answer.json();
  assert.ok(content && sources.every(s => s.recordId !== "injected"));
  assert.deepEqual(new Set(sources.map(s=>s.recordId)),new Set(["8","a1","m1"]));
  assert.ok(sources.every(s => typeof s.proof === "string"));
  assert.equal((await (await fetch(endpoint+"state",{headers})).json()).revision,0);
  const messages=[{id:"q1",role:"user",scope:"study",content:ask.question},
    {id:"a1",role:"assistant",scope:"study",content,sources,suggestedTasks}];
  const save=await post("state",{revision:0,scope:"study",messages},headers,"PUT");
  assert.equal(save.status,200);
  const saved=await save.json();
  assert.equal(saved.messages[1].sources.length,3);
  assert.equal((await post("state",{revision:0},headers,"DELETE")).status,409);
  assert.equal((await post("state",{revision:saved.revision},headers,"DELETE")).status,200);
});

test("local Ask PolyFlow uses the current demo context and can answer in English", async t => {
  const site=await startFixture({ env:{DEEPSEEK_MOCK:"1"} });
  t.after(site.close);
  const res=await fetch(site.address+"/api/copilot/ask",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({question:"What reading is available?",scope:"study",currentRoute:"home",language:"en",
      context:{materials:[{id:"local-guide",title:"Guide to sampling",course:"Research Methods"}]}})});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.match(data.answer,/[a-z]/i);
  assert.equal(data.sources[0].recordId,"local-guide");
});
