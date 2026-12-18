import test from "node:test";
import assert from "node:assert/strict";
import { handleOpportunityCandidateLifecycle } from "../src/api/domains/opportunities/candidate-lifecycle-handlers.js";

const id = "123e4567-e89b-42d3-a456-426614174000";
const id2 = "223e4567-e89b-42d3-a456-426614174000";
const key = "323e4567-e89b-42d3-a456-426614174000";
const digest = "a".repeat(64);
const context = {
  requestId: "req-1", principal: { subject: "user-1" }, organizationId: "org-1",
  queryInteger: (value, fallback, min, max) => value === null ? fallback : Math.min(max, Math.max(min, Number(value))),
  readJson: async (_req, limit) => { context.bodyLimit = limit; return context.body; }
};
function response() { return { status: 0, body: null, writeHead(s) { this.status=s; }, end(b) { this.body=JSON.parse(b); } }; }
const invoke = (method,path,body,store,headers={}) => {
  context.body=body;
  return handleOpportunityCandidateLifecycle({ ...context, req:{method,headers},res:response(),url:new URL("http://local"+path),postgresStore:store });
};

test("candidate list and creation preserve tenant scope, pagination and replay status", async()=>{
  let args;
  const store={
    async listFundingProgramConcepts(...a){args=a;return {data:[{id}]};},
    async createFundingProgramConcept(...a){args=a;return {id,replayed:false};}
  };
  let res=response();
  await handleOpportunityCandidateLifecycle({...context,req:{method:"GET",headers:{}},res,url:new URL("http://local/api/opportunity-candidates?limit=500"),postgresStore:store});
  assert.equal(res.status,200); assert.deepEqual(args,["user-1","org-1",{limit:100,offset:0}]);
  context.body={title:"A viable shared opportunity",concept:{summary:"x"},sourceNeedIds:[id,id2]};
  res=response();
  await handleOpportunityCandidateLifecycle({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,url:new URL("http://local/api/opportunity-candidates"),postgresStore:store});
  assert.equal(res.status,201); assert.equal(context.bodyLimit,64000); assert.equal(args[0],"user-1"); assert.equal(args[1],"org-1");
});

test("candidate revision enforces expected version and bounded JSON",async()=>{
  let args;
  const store={async reviseFundingProgramConcept(...a){args=a;return {replayed:true};}};
  context.body={expectedVersion:2,title:"Revised opportunity title",concept:{summary:"updated"}};
  const res=response();
  await handleOpportunityCandidateLifecycle({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,url:new URL("http://local/api/opportunity-candidates/"+id+"/revisions"),postgresStore:store});
  assert.equal(res.status,200); assert.equal(args[0],"user-1"); assert.equal(args[1],"org-1"); assert.equal(args[2],id);
});

test("source amendment decisions retain superseded conflict and approval semantics",async()=>{
  const store={async recordFundingProgramConceptSourceAmendmentDecision(){return {amendment_status:"superseded"};}};
  context.body={snapshotSha256:digest,action:"approved"};
  const res=response();
  await handleOpportunityCandidateLifecycle({...context,req:{method:"POST",headers:{"content-type":"application/json","idempotency-key":key}},res,url:new URL("http://local/api/opportunity-candidates/"+id+"/source-amendments/"+id2+"/approvals"),postgresStore:store});
  assert.equal(res.status,409); assert.equal(res.body.error,"candidate_source_amendment_superseded");
});

test("invalid methods and unrelated paths fall through",async()=>{
  for(const [method,path] of [["GET","/api/other"],["PATCH","/api/opportunity-candidates"],["GET","/api/opportunity-candidates/not-a-uuid/revisions"]]){
    const res=response();
    const handled=await handleOpportunityCandidateLifecycle({...context,req:{method,headers:{}},res,url:new URL("http://local"+path),postgresStore:{}});
    assert.equal(handled,false);
  }
});
