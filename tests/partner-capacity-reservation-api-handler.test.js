import test from "node:test";
import assert from "node:assert/strict";
import { handlePartnerCapacityReservations } from "../src/api/domains/partners/capacity-reservation-handlers.js";

const org = "123e4567-e89b-42d3-a456-426614174000";
const provider = "123e4567-e89b-42d3-a456-426614174001";
const declaration = "123e4567-e89b-42d3-a456-426614174002";
const reservation = "123e4567-e89b-42d3-a456-426614174003";
const key = "123e4567-e89b-42d3-a456-426614174004";
function response() {
  return { statusCode: null, body: null, writeHead(status) { this.statusCode = status; },
    end(value) { this.body = JSON.parse(value); } };
}
function context({method="GET",path="/api/partner-capacity-reservations",body={},headers={},store={}}={}) {
  const postgresStore = {
    async listPartnerCapacityReservations(...args) { return {data:[],received:args}; },
    async createPartnerCapacityReservation(...args) { return {id:reservation,replayed:false,received:args}; },
    async transitionPartnerCapacityReservation(...args) { return {id:reservation,replayed:false,received:args}; },
    ...store
  };
  return {req:{method,headers:{"content-type":"application/json",...headers}},res:response(),
    url:new URL(path,"http://localhost"),requestId:"reservation-request",
    postgresStore,principal:{subject:"tenant-admin"},organizationId:org,
    queryInteger(value,fallback,min,max){return value==null?fallback:Math.min(max,Math.max(min,Number(value)));},
    async readJson(){return body;}};
}

test("capacity reservation list is tenant-scoped and paginated",async()=>{
  const c=context({path:"/api/partner-capacity-reservations?limit=20&offset=4"});
  assert.equal(await handlePartnerCapacityReservations(c),true);
  assert.equal(c.res.statusCode,200);
  assert.deepEqual(c.res.body.received,["tenant-admin",org,{limit:20,offset:4}]);
});

test("capacity reservation request validates declaration, quantity, time window and idempotency",async()=>{
  const body={declarationId:declaration,providerOrganizationId:provider,quantity:4,capacityUnit:"engineers",
    windowStart:"2027-01-01T00:00:00Z",windowEnd:"2027-02-01T00:00:00Z",
    expiresAt:new Date(Date.now()+86400000).toISOString()};
  let received;
  const c=context({method:"POST",headers:{"idempotency-key":key},body,
    store:{async createPartnerCapacityReservation(...args){received=args;return{id:reservation,replayed:false};}}});
  assert.equal(await handlePartnerCapacityReservations(c),true);
  assert.equal(c.res.statusCode,201);
  assert.equal(received[0],"tenant-admin");
  assert.equal(received[1],org);
  assert.deepEqual(received[2],{...body,windowStart:new Date(body.windowStart).toISOString(),windowEnd:new Date(body.windowEnd).toISOString(),expiresAt:new Date(body.expiresAt).toISOString()});
  assert.equal(received[3],key);
  const invalid=context({method:"POST",headers:{"idempotency-key":key},body:{...body,quantity:0}});
  await handlePartnerCapacityReservations(invalid);
  assert.equal(invalid.res.statusCode,422);
  const missingKey=context({method:"POST",body});
  await handlePartnerCapacityReservations(missingKey);
  assert.equal(missingKey.res.statusCode,400);
});

test("capacity reservation transitions map bilateral actions and preserve idempotency",async()=>{
  let received;
  const c=context({method:"POST",path:`/api/partner-capacity-reservations/${reservation}/approve`,
    headers:{"idempotency-key":key},body:{},
    store:{async transitionPartnerCapacityReservation(...args){received=args;return{id:reservation,replayed:false};}}});
  assert.equal(await handlePartnerCapacityReservations(c),true);
  assert.equal(c.res.statusCode,201);
  assert.deepEqual(received,["tenant-admin",org,reservation,"provider_approved",undefined,key,"reservation-request"]);
  const invalid=context({method:"POST",path:`/api/partner-capacity-reservations/${reservation}/decline`,
    headers:{"idempotency-key":key},body:{reason:"x"}});
  await handlePartnerCapacityReservations(invalid);
  assert.equal(invalid.res.statusCode,422);
  const missingReason=context({method:"POST",path:`/api/partner-capacity-reservations/${reservation}/release`,
    headers:{"idempotency-key":key},body:{}});
  await handlePartnerCapacityReservations(missingReason);
  assert.equal(missingReason.res.statusCode,422);
});

test("capacity reservation handler leaves unrelated routes untouched",async()=>{
  assert.equal(await handlePartnerCapacityReservations(context({path:"/api/partner-capacity"})),false);
  assert.equal(await handlePartnerCapacityReservations(context({method:"PATCH"})),false);
});
