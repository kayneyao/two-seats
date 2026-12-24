import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planConversion, prettyTitle, srtToVtt } from '../server/library.js';
import { Room } from '../server/room.js';
import { parseYouTubeId } from '../server/youtube.js';

function setup() {
  let t = 0;
  const room = new Room({ now: () => t });
  room.join('a', 'A');
  room.join('b', 'B');
  const ready = (id, position = 0) => room.status(id, { ready: true, position, epoch: room.epoch });
  const stall = (id, position) => room.status(id, { ready: false, position, epoch: room.epoch });
  const start = () => {
    room.load(room.makeItem({ kind: 'movie', id: 'm', title: 'M' }));
    ready('a');
    ready('b');
  };
  return { room, ready, stall, start, wait: (s) => (t += s * 1000) };
}

test('a new video starts only once everyone has it moving', () => {
  const { room, ready, wait } = setup();
  room.load(room.makeItem({ kind: 'movie', id: 'm', title: 'M' }));
  ready('a', 0.4);
  wait(5);
  assert.equal(room.currentPosition(), 0);
  ready('b', 0.3);
  wait(2);
  assert.equal(room.currentPosition(), 2.3);
});

test('when one person buffers, the room holds at their spot and then resumes', () => {
  const { room, ready, stall, start, wait } = setup();
  start();
  wait(10);
  stall('b', 9);
  wait(8);
  assert.equal(room.currentPosition(), 9);
  ready('b', 9.2);
  wait(1);
  assert.equal(room.currentPosition(), 10.2);
});

test('a stuck person is given up on, then cannot hold the room again right away', () => {
  const { room, stall, start, wait } = setup();
  start();
  wait(10);
  stall('b', 10);
  wait(31);
  assert.equal(room.tick(), true);
  wait(5);
  assert.equal(room.currentPosition(), 15);
  assert.equal(stall('b', 10), false);
});

test('leaving while everyone waits for you lets the others carry on', () => {
  const { room, stall, start, wait } = setup();
  start();
  wait(10);
  stall('b', 10);
  wait(5);
  room.leave('b');
  wait(1);
  assert.equal(room.currentPosition(), 11);
});

test('someone leaving normally does not move the position', () => {
  const { room, start, wait } = setup();
  start();
  wait(10);
  room.leave('b');
  wait(1);
  assert.equal(room.currentPosition(), 11);
});

test('reports from before a pause or seek are ignored', () => {
  const { room, start, wait } = setup();
  start();
  wait(10);
  const epoch = room.epoch;
  room.seek(100);
  assert.equal(room.status('b', { ready: false, position: 10, epoch }), false);
  assert.equal(room.currentPosition(), 100);
});

test('both people reporting the end only advances the queue once', () => {
  const { room, start } = setup();
  start();
  for (const id of ['x', 'y']) room.enqueue(room.makeItem({ kind: 'movie', id, title: id }));
  const key = room.media.key;
  room.ended(key);
  room.ended(key);
  assert.equal(room.media.id, 'x');
  assert.equal(room.queue.length, 1);
});

test('movies resume near where they were left', () => {
  const { room, start, wait } = setup();
  start();
  wait(600);
  room.load(room.makeItem({ kind: 'youtube', id: 'y', title: 'Y' }));
  room.load(room.makeItem({ kind: 'movie', id: 'm', title: 'M' }));
  assert.equal(room.currentPosition(), 597);
});

test('speed moves the shared position, only on YouTube, and resets for the next video', () => {
  const { room, ready, start, wait } = setup();
  start();
  assert.equal(room.setRate(2), false);
  room.load(room.makeItem({ kind: 'youtube', id: 'y', title: 'Y' }));
  ready('a');
  ready('b');
  wait(10);
  assert.equal(room.setRate(1.55), true);
  wait(10);
  assert.equal(room.rate, 1.5);
  assert.equal(room.currentPosition(), 25);
  assert.equal(room.setRate(NaN), false);
  room.load(room.makeItem({ kind: 'youtube', id: 'z', title: 'Z' }));
  assert.equal(room.rate, 1);
});

test('YouTube links', () => {
  const id = 'dQw4w9WgXcQ';
  for (const link of [id, `https://www.youtube.com/watch?v=${id}&t=4`, `youtu.be/${id}?si=x`, `https://m.youtube.com/shorts/${id}`, `https://youtube.com/live/${id}`]) {
    assert.equal(parseYouTubeId(link), id, link);
  }
  for (const link of ['', 'https://evil.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com/@someone']) assert.equal(parseYouTubeId(link), null, link);
});

test('titles and subtitles', () => {
  assert.equal(prettyTitle('/m/The.Big.Film.2019.1080p.BluRay.x264.mkv'), 'The Big Film 2019');
  assert.equal(prettyTitle('/m/1080p.mp4'), '1080p');
  assert.match(srtToVtt('1\r\n00:00:01,500 --> 00:00:02,000\r\nHi, you\r\n'), /^WEBVTT\n\n1\n00:00:01\.500 --> 00:00:02\.000\nHi, you\n$/);
});

test('conversion plan', () => {
  const probe = (v, a) => ({ format: { bit_rate: '4000000' }, streams: [{ codec_type: 'video', width: 1920, pix_fmt: 'yuv420p', ...v }, { codec_type: 'audio', channels: 2, ...a }] });
  assert.equal(planConversion(probe({ codec_name: 'h264' }, { codec_name: 'aac' }), '.mp4').direct, true);
  assert.equal(planConversion(probe({ codec_name: 'h264' }, { codec_name: 'aac' }), '.mkv').direct, false);
  assert.equal(planConversion(probe({ codec_name: 'hevc' }, { codec_name: 'aac' }), '.mp4').copyVideo, false);
  assert.equal(planConversion(probe({ codec_name: 'h264' }, { codec_name: 'ac3', channels: 6 }), '.mkv').copyAudio, false);
});
