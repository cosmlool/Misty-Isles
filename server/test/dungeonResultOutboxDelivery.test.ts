import assert from 'node:assert/strict';
import test from 'node:test';
import { compactMirroredDeliveredDungeonResultEvents, dispatchPendingDungeonResultEvents, enqueueDungeonResultEvents } from '../src/dungeonResultOutboxDelivery.js';

function event(eventId:string,playerId:string,status:'pending'|'delivered'='pending',createdAt=1){return {eventId,runId:'run_1',playerId,messageType:'combatResult',payload:{requestId:eventId,text:'done'},status,createdAt,...(status==='delivered'?{deliveredAt:createdAt+1}:{})};}

test("dispatches only this player's pending events in stable order and acknowledges after send",()=>{
  const outbox={e2:event('e2','p1','pending',2),e1:event('e1','p1','pending',1),other:event('other','p2'),done:event('done','p1','delivered')};
  const calls:string[]=[];
  const count=dispatchPendingDungeonResultEvents({playerId:'p1',outbox,send:(type,payload)=>{calls.push('send:'+String(payload.requestId));},acknowledge:id=>calls.push('ack:'+id)});
  assert.equal(count,2);
  assert.deepEqual(calls,['send:e1','ack:e1','send:e2','ack:e2']);
});

test('does not acknowledge an event when transport send fails',()=>{
  const calls:string[]=[];
  assert.throws(()=>dispatchPendingDungeonResultEvents({playerId:'p1',outbox:{e1:event('e1','p1'),e2:event('e2','p1')},send:()=>{calls.push('send');throw new Error('socket unavailable');},acknowledge:()=>calls.push('ack')}),/socket unavailable/);
  assert.deepEqual(calls,['send']);
});

test('does not acknowledge when persistence acknowledgement fails',()=>{
  const calls:string[]=[];
  assert.throws(()=>dispatchPendingDungeonResultEvents({playerId:'p1',outbox:{e1:event('e1','p1')},send:()=>calls.push('send'),acknowledge:()=>{calls.push('ack');throw new Error('wal unavailable');}}),/wal unavailable/);
  assert.deepEqual(calls,['send','ack']);
});

test('fails closed on an outbox key that does not match its event ID',()=>{
  const calls:string[]=[];
  const outbox:any={wrong:event('different','p1'),other:event('other','p2')};
  assert.throws(()=>dispatchPendingDungeonResultEvents({playerId:'p1',outbox,send:()=>calls.push('send'),acknowledge:()=>calls.push('ack')}),/malformed/);
  assert.deepEqual(calls,[]);
});

test('fails closed on invalid status and missing delivery timestamp',()=>{
  const calls:string[]=[];
  const invalidStatus:any={e1:{...event('e1','p1'),status:'sent'}};
  assert.throws(()=>dispatchPendingDungeonResultEvents({playerId:'p1',outbox:invalidStatus,send:()=>calls.push('send'),acknowledge:()=>calls.push('ack')}),/malformed/);
  const missingTimestamp:any={e1:{...event('e1','p1','delivered'),deliveredAt:undefined}};
  assert.throws(()=>dispatchPendingDungeonResultEvents({playerId:'p1',outbox:missingTimestamp,send:()=>calls.push('send'),acknowledge:()=>calls.push('ack')}),/timestamp/);
  assert.deepEqual(calls,[]);
});


test('enqueue creates durable pending events and preserves identical retries',()=>{
  const event={eventId:'dungeon:run_1:p1:combatResult',runId:'run_1',playerId:'p1',messageType:'combatResult',payload:{requestId:'req1'}};
  const first=enqueueDungeonResultEvents({outbox:{},events:[event],now:10});
  assert.equal(first[event.eventId].status,'pending');
  assert.equal(first[event.eventId].createdAt,10);
  const retry=enqueueDungeonResultEvents({outbox:first,events:[event],now:20});
  assert.deepEqual(retry,first);
});

test('enqueue rejects an event ID reused for a different payload',()=>{
  const event={eventId:'dungeon:run_1:p1:combatResult',runId:'run_1',playerId:'p1',messageType:'combatResult',payload:{requestId:'req1'}};
  const first=enqueueDungeonResultEvents({outbox:{},events:[event],now:10});
  assert.throws(()=>enqueueDungeonResultEvents({outbox:first,events:[{...event,payload:{requestId:'other'}}],now:20}),/already bound/);
});


test('each reconnect receives only its own pending result and retains the other member event',()=>{
  const p1=event('dungeon:run_1:p1:combatResult','p1','pending',1);
  const p2=event('dungeon:run_1:p2:combatResult','p2','pending',2);
  let outbox:any={[p1.eventId]:p1,[p2.eventId]:p2};
  const p1Messages:string[]=[];
  const p1Count=dispatchPendingDungeonResultEvents({
    playerId:'p1',
    outbox,
    send:(type,payload)=>p1Messages.push(String(payload.requestId)),
    acknowledge:eventId=>{outbox={...outbox,[eventId]:{...outbox[eventId],status:'delivered',deliveredAt:10}};},
  });
  assert.equal(p1Count,1);
  assert.deepEqual(p1Messages,[p1.eventId]);
  assert.equal(outbox[p1.eventId].status,'delivered');
  assert.equal(outbox[p2.eventId].status,'pending');

  const p2Messages:string[]=[];
  const p2Count=dispatchPendingDungeonResultEvents({
    playerId:'p2',
    outbox,
    send:(type,payload)=>p2Messages.push(String(payload.requestId)),
    acknowledge:eventId=>{outbox={...outbox,[eventId]:{...outbox[eventId],status:'delivered',deliveredAt:20}};},
  });
  assert.equal(p2Count,1);
  assert.deepEqual(p2Messages,[p2.eventId]);
  assert.equal(outbox[p2.eventId].status,'delivered');
  assert.equal(dispatchPendingDungeonResultEvents({playerId:'p1',outbox,send:()=>assert.fail('p1 event already delivered'),acknowledge:()=>assert.fail('no pending p1 event')}),0);
  assert.equal(dispatchPendingDungeonResultEvents({playerId:'p2',outbox,send:()=>assert.fail('p2 event already delivered'),acknowledge:()=>assert.fail('no pending p2 event')}),0);
});


test('reconnect retries compaction of an acknowledged event left behind by a crash',()=>{
  const delivered=event('dungeon:run_1:p1:combatResult','p1','delivered',10);
  const runs={run_1:{status:'completed',preparedEncounter:{outboxEvents:[{
    eventId:delivered.eventId,runId:delivered.runId,playerId:delivered.playerId,
    messageType:delivered.messageType,payload:delivered.payload,
  }]}}};
  let outbox:any={[delivered.eventId]:delivered};
  let removed:string[]=[];
  const count=dispatchPendingDungeonResultEvents({
    playerId:'p1',
    outbox,
    send:()=>assert.fail('an acknowledged event must not be resent on reconnect'),
    acknowledge:()=>assert.fail('an acknowledged event must not be acknowledged twice'),
    afterDispatch:()=>{
      const result=compactMirroredDeliveredDungeonResultEvents({outbox,runs});
      outbox=result.outbox;
      removed=result.removedEventIds;
    },
  });
  assert.equal(count,0);
  assert.deepEqual(removed,[delivered.eventId]);
  assert.deepEqual(outbox,{});
});
