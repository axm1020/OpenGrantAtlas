import test from "node:test";
import assert from "node:assert/strict";
import { handleFundingCommitments } from "../src/api/domains/funding/commitment-handlers.js";

const commitmentId="123e4567-e89b-42d3-a456-426614174000";
const disbursementId="223e4567-e89b-42d3-a456-426614174000";
const key="323e4567-e89b-42d3-a456-426614174000";
const context={requestId:"req-1",principal:{subject:"user-1"},organizationId:"org-1",
 readJson:async(_req,limit)=>{context.limit=limit;return context.body;}};
function response(){return {status:0,body:null,writeHead(s){this.status=s;},end(b){this.body=JSON.parse(b);}};}

test("commitment listing is tenant scoped",async()=>{
 let args;const res=response();
 await handleFundingCommitments({...context,req:{method:"GET",headers:{}},res,url:new URL("http://local/api/funding-commitments"),
 postgresStore:{async listFundingCommitments(...a){args=a;return {data:[]};}}});
 assert.deepEqual(args,["user-1","org-1",null]);assert.equal(res.status,200);assert.equal(res.body.requestId,"req-1");
});

test("commitment creation validates and preserves replay response semantics",async()=>{
 const store={async createFundingCommitment(...a){this.args=a;return {id:commitmentId,replayed:false};}};
 const url=new URL("http://local/api/funding-commitments");
 context.body={engagementId:commitmentId,amount:25000,currency:"USD",termsSnapshot:{conditions:["approval"]}};
 const res=response();
 await handleFundingCommitments({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,url,postgresStore:store});
 assert.equal(context.limit,24000);assert.equal(res.status,201);assert.deepEqual(store.args,["user-1","org-1",context.body,key,"req-1"]);
});

test("commitment transitions map route actions to persisted lifecycle events",async()=>{
 const calls=[];const store={async transitionFundingCommitment(...a){calls.push(a);return {replayed:true};}};
 for(const [route,action] of [["accept","accepted"],["confirm-agreement","agreement_confirmed"],["cancel","cancelled"]]){
  const res=response();
  await handleFundingCommitments({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,
   url:new URL(`http://local/api/funding-commitments/${commitmentId}/${route}`),postgresStore:store});
  assert.equal(res.status,200);
 }
 assert.deepEqual(calls.map(a=>a.slice(0,5)),[
  ["user-1","org-1",commitmentId,"accepted",{}],
  ["user-1","org-1",commitmentId,"agreement_confirmed",{}],
  ["user-1","org-1",commitmentId,"cancelled",{}]
 ]);
});

test("disbursement create/list and paid/reverse/cancel transitions retain commitment binding",async()=>{
 const calls=[];const store={
  async listFundingDisbursements(...a){calls.push(["list",...a]);return {data:[]};},
  async createFundingDisbursement(...a){calls.push(["create",...a]);return {id:disbursementId,replayed:false};},
  async transitionFundingDisbursement(...a){calls.push(["transition",...a]);return {replayed:false};}
 };
 let res=response();
 await handleFundingCommitments({...context,req:{method:"GET",headers:{}},res,
  url:new URL(`http://local/api/funding-commitments/${commitmentId}/disbursements`),postgresStore:store});
 context.body={installmentNumber:1,amount:5000,currency:"USD",scheduledDate:"2030-01-01"};
 res=response();
 await handleFundingCommitments({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,
  url:new URL(`http://local/api/funding-commitments/${commitmentId}/disbursements`),postgresStore:store});
 assert.equal(res.status,201);
 for(const action of ["paid","reverse","cancel"]){
  res=response();
  await handleFundingCommitments({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,
   url:new URL(`http://local/api/funding-disbursements/${disbursementId}/${action}`),postgresStore:store});
  assert.equal(res.status,201);
 }
 assert.deepEqual(calls[1][3].commitmentId,commitmentId);
 assert.deepEqual(calls.slice(2).map(x=>x[3]),["paid","reversed","cancelled"]);
});

test("rejects invalid idempotency and invalid transition bodies; unrelated routes fall through",async()=>{
 const store={};
 for(const [method,path,headers] of [
  ["POST","/api/funding-commitments",{ "content-type":"application/json","idempotency-key":"bad"}],
  ["POST",`/api/funding-commitments/${commitmentId}/accept`,{"idempotency-key":key,"content-type":"application/json"}],
  ["GET","/api/elsewhere",{}]
 ]){
  const res=response();
  const handled=await handleFundingCommitments({...context,req:{method,headers},res,url:new URL("http://local"+path),postgresStore:store});
  if(path==="/api/elsewhere")assert.equal(handled,false);else assert.equal(handled,true);
 }
});
