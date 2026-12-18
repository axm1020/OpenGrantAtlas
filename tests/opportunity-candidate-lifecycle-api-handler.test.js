import test from "node:test";
import assert from "node:assert/strict";
import { handleOpportunityCandidateLifecycle } from "../src/api/domains/opportunities/candidate-lifecycle-handlers.js";

const candidateId = "123e4567-e89b-42d3-a456-426614174000";
const needA = "223e4567-e89b-42d3-a456-426614174000";
const needB = "323e4567-e89b-42d3-a456-426614174000";
const key = "423e4567-e89b-42d3-a456-426614174000";
const context = {
 requestId:"req-1", principal:{subject:"user-1"}, organizationId:"org-1",
 queryInteger:(v,d,min,max)=>v===null?d:Math.min(max,Math.max(min,Number(v))),
 readJson:async(_req,limit)=>{context.limit=limit;return context.body;}
};
function response(){return {status:0,body:null,writeHead(s){this.status=s;},end(b){this.body=JSON.parse(b);}};}

test("candidate listing keeps tenant scope and pagination bounds",async()=>{
 let args; const res=response();
 const handled=await handleOpportunityCandidateLifecycle({...context,req:{method:"GET",headers:{}},res,url:new URL("http://local/api/opportunity-candidates?limit=500&offset=-2"),
 postgresStore:{async listFundingProgramConcepts(...a){args=a;return {data:[],count:0};}}});
 assert.equal(handled,true);assert.equal(res.status,200);
 assert.deepEqual(args,["user-1","org-1",{limit:100,offset:0}]);assert.equal(res.body.requestId,"req-1");
});

test("candidate creation validates JSON, idempotency and source need identifiers",async()=>{
 const store={async createFundingProgramConcept(...a){this.args=a;return {id:candidateId,replayed:false};}};
 const url=new URL("http://local/api/opportunity-candidates");
 let res=response();
 await handleOpportunityCandidateLifecycle({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,url,postgresStore:store});
 assert.equal(res.status,422);
 context.body={title:"A credible opportunity",concept:{summary:"shared need"},sourceNeedIds:[needA,needB]};
 res=response();
 await handleOpportunityCandidateLifecycle({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,url,postgresStore:store});
 assert.equal(context.limit,64000);assert.equal(res.status,201);
 assert.deepEqual(store.args,["user-1","org-1",{title:"A credible opportunity",concept:{summary:"shared need"},sourceNeedIds:[needA,needB]},key,"req-1"]);
});

test("unrelated paths and unsupported methods fall through",async()=>{
 for(const [method,path] of [["GET","/api/other"],["PATCH","/api/opportunity-candidates"],["GET","/api/opportunity-candidates/not-a-uuid/revisions"]]){
  assert.equal(await handleOpportunityCandidateLifecycle({...context,req:{method,headers:{}},res:response(),url:new URL("http://local"+path),postgresStore:{}}),false);
 }
});
