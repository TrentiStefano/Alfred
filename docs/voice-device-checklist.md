# Voice mode device checklist

The hands-on half of the [voice support matrix](voice-support-matrix.md): what only a person, a real voice and a real device can show. Use fake data only. Keep names, the tailnet address and screenshots out of commits and issues.

Run sections 1 to 5 once per engine you want supported, on the Desktop app and on the iPhone Home Screen app. Allow about 30 minutes per device and engine. For each route note pass or fail, and what you heard.

## Before you start

- [ ] NeMo is running, and Sophon if you test it. See [voice setup](voice-setup.md#sophon-with-nemo).
- [ ] Under **Settings → Voice engine**, the engine is available and **Test exchange** speaks.
- [ ] The iPhone app was opened from the Home Screen icon, not Safari.
- [ ] A new **Thread**, so the checks do not mix with real conversations.

## 1. A conversation on each audio route

Do this with the built-in speakers, wired headphones and Bluetooth headphones.

- [ ] Say "Hi Alfred", then "Suggest a quick pasta dinner". The caption shows your words. Alfred says it has asked, then speaks the answer.
- [ ] Say "Mi consigli un dolce?" in the same call. The answer comes in Italian.
- [ ] While Alfred speaks a long answer, say "Wait, stop". With Sophon it falls silent at once. With the classic engine it goes on: tap the shape instead.
- [ ] Stay quiet while Alfred speaks. It never answers itself or shows its own words as yours.
- [ ] **Bluetooth only:** switch the headphones off mid-answer. Speech stops and does not carry on through the speakers. The screen says "Audio route disconnected. Tap Resume voice when ready.", and resuming works.

## 2. A real room

- [ ] Play music or a TV at normal volume and ask a question. Your words arrive, and the TV starts no request.
- [ ] Have someone else talk nearby while Alfred answers. Note whether it stops or takes their words as yours.
- [ ] Tap **Mute** and speak. Nothing appears. Unmute and speak: it works.

## 3. Interruptions by the device

On the iPhone, with a call open and Alfred speaking:

- [ ] Lock the screen. Sound stops, and nothing said while locked appears after unlocking.
- [ ] Switch to another app and speak. Nothing appears when you return.
- [ ] Receive a phone call. Alfred stops, and does not listen during or after it until you start again.

On either device:

- [ ] Turn Wi-Fi off mid-answer. The call ends with a reason. Turn it on and start again: the earlier request appears once.
- [ ] Stop the engine mid-call. The screen says it stopped and offers **Use the backup engine**, which works.

## 4. Spoken Approvals

- [ ] Ask for a fake note to be saved. Alfred reads back exactly what it will save, then waits.
- [ ] While it reads, say "approve". Nothing is approved.
- [ ] After it reads, say "sure". Nothing is approved. Say "approve": exactly one note is saved.
- [ ] Ask for another, and let a TV or someone else talk while it waits. Nothing is approved.
- [ ] Ask for the note to be deleted. Alfred stops listening and asks for the password on screen.

## 5. Surfaces and natural delivery

- [ ] Ask for a short list on screen, sort it, then say "tell me more about the second one". Alfred picks the second item as displayed.
- [ ] Ask something slow, then keep talking. The result waits for a pause and is said once.

## 6. Thirty minutes

- [ ] Keep one call open for 30 minutes of ordinary use. Answers do not get slower, and the call does not drop.

## Afterwards

Give the results to the ticket as pass or fail for each device, route and engine. A row in the matrix changes to supported only for a combination that passed.
