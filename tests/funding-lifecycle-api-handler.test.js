import test from "node:test";
import assert from "node:assert/strict";
import { handleFundingLifecycle } from "../src/api/domains/funders/funding-lifecycle-handlers.js";

const id="123e4567-e89b-42d3-a456-426614174000";
const key="223e4567-e89b-42d3-a456-426614174000";
const engagementId="323e4567-e89b-42d3-a456-426614174000";
const context={requestId:"req-1",principal:{subject:"user-1"},organizationId:"org-1",
 readJson:async(_req,limit)=>{context.bodyLimit=limit;return context.body;}};
function response(){return{status:0,body:null,writeHead(s){this.status=s;},end(b){this.body=JSON.parse(b);}};}
const run=({method,path,body,headers={},store})=>{context.body=body;const res=response();return handleFundingLifecycle({...context,req:{method,headers},res,url:new URL("http://local"+path),postgresStore:store}).then(handled=>({handled,res}));};

test("commitment listing remains organization scoped and engagement filtered",async()=>{
 let args; const {res,handled}=await run({method:"GET",path:"/api/funding-commitments?engagementId="+id,store:{async listFundingCommitments(...a){args=a;return{data:[]};}}});
 assert.equal(handled,true);assert.equal(res.status,200);assert.deepEqual(args,["user-1","org-1",id]);
});

test("commitment creation validates amount, currency, engagement and idempotency",async()=>{
 const store={async createFundingCommitment(...a){this.args=a;return{id,replayed:false};}};
 const body={engagementId,amount:1000,currency:"USD",termsSnapshot:{conditions:[]}};
 let x=await run({method:"POST",path:"/api/funding-commitments",body,headers:{"content-type":"application/json","idempotency-key":key},store});
 assert.equal(x.res.status,201);assert.equal(context.bodyLimit,24000);assert.equal(store.args[0],"user-1");assert.equal(store.args[1],"org-1");
 x=await run({method:"POST",path:"/api/funding-commitments",body:{...body,amount:-1},headers:{"content-type":"application/json","idempotency-key":key},store});
 assert.equal(x.res.status,422);
});

test("commitment transitions map actions and preserve replay status",async()=>{
 let args;const store={async transitionFundingCommitment(...a){args=a;return{replayed:true};}};
 const x=await run({method:"POST",path:"/api/funding-commitments/"+id+"/confirm-agreement",body:{agreementReference:"signed"},headers:{"content-type":"application/json","idempotency-key":key},store});
 assert.equal(x.res.status,200);assert.equal(args[3],"agreement_confirmed");assert.equal(args[0],"user-1");
});

test("disbursement creation binds commitment and validates installment data",async()=>{
 let args;const store={async createFundingDisbursement(...a){args=a;return{id,replayed:false};}};
 const body={installmentNumber:1,amount:250,currency:"USD",scheduledDate:"2027-01-01"};
 const x=await run({method:"POST",path:"/api/funding-commitments/"+id+"/disbursements",body,headers:{"content-type":"application/json","idempotency-key":key},store});
 assert.equal(x.res.status,201);assert.equal(context.bodyLimit,4096);assert.deepEqual(args[2],{...body,commitmentId:id});
});

test("disbursement transitions and unsupported routes retain dispatch behavior",async()=>{
 let args;const store={async transitionFundingDisbursement(...a){args=a;return{replayed:false};}};
 const x=await run({method:"POST",path:"/api/funding-disbursements/"+id+"/reverse",body:{reason:"reconciliation"},headers:{"content-type":"application/json","idempotency-key":key},store});
 assert.equal(x.res.status,201);assert.equal(args[3],"reversed");
 const y=await run({method:"PATCH",path:"/api/funding-commitments",store:{}});
 assert.equal(y.handled,false);
});
