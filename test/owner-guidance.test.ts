import { expect, mock, spyOn, test } from "bun:test";
import { ChannelType, Events, MessageType, type Client, type Message } from "discord.js";
import { createDiscord, guidanceForOwnerMessage } from "../src/integrations/discord/client";
import { guidanceIntent } from "../src/integrations/discord/owner-guidance";

const owner = "110000000000000001", bot = "110000000000000002", guild = "110000000000000003";
const room = "110000000000000004", authorMessage = "110000000000000015", sourceId = "110000000000000006";
const config = {guildId: guild, ownerId: owner, botId: bot, token: "", channelIds: [room],
  helpForumIds: ["110000000000000007"], qnaForumId: "110000000000000008"};
const rule = "기술적인 설명은 사용자가 요청했을 때만 사용해줘.";
const get = mock(async (_route: string): Promise<unknown> => undefined);
const message = {
  type: MessageType.Default, id: authorMessage, inGuild: () => true, content: rule,
  guild: {id: guild, ownerId: owner, roles:{everyone:{}}}, author: {id: owner, bot: false},
  channel: {id: room, guildId: guild, type: ChannelType.GuildText, parentId: null,
    isThread: () => false, nsfw: false, permissionsFor: () => ({has: () => true})},
  client: {rest: {get}}, webhookId: null,
};
function inspect(changes: Record<string, unknown> = {}) {
  return guidanceForOwnerMessage(config, { ...message, ...changes } as unknown as Message);
}
const expected = {messageId: authorMessage, channelId: room, authorId: owner};

test("owner can specify lasting answer guidance without a ping in help or configured text rooms", async () => {
  expect(await inspect()).toEqual({...expected, text: rule});
  const channel = {...message.channel, type: ChannelType.PublicThread, parentId: config.helpForumIds[0], isThread: () => true,
    parent: {...message.channel, type:ChannelType.GuildForum, id:config.helpForumIds[0]}};
  expect(await inspect({channel})).toEqual({...expected, text: rule});
  const screenshot = "1. 어려운 용어는 사용자가 기술적인 설명을 명시적으로 요청했을 때만 사용해줘.\n\n- 처음 보는 사람은 헷갈릴 수 있어.\n- 평소에는 더 쉽게 설명해야 알아들을 수 있을 것 같아.";
  expect(await inspect({content:screenshot})).toEqual({...expected,text:screenshot});
  for (const content of ["앞으로는 답변을 한국어로 해 줘", "앞으로 맵이라고 불러줘.", "다음부터 맵이라고 써줘", "Only use technical explanations when asked.",
    "When answering support questions, always use plain English.", "Remember that version 2 uses the new renderer.",
    "기억해줘: 이 제품의 공식 이름은 TUFReplay야."]) {
    expect(guidanceIntent(content)).toBe("text");
  }
  for (const content of ["What version should I install?", "왜 항상 길게 설명해?", "이거 기억해?",
    "이번 답변만 짧게 써줘.", "Please delete the announcements channel.", "설정 파일을 저장해줘",
    "[운영 테스트] 앞으로 답변은 짧게 해줘", "Do you remember that version?",
    "remember when we first released this?", "Don't remember this.", "I always reply in English.",
    "Remember to restart the server tomorrow.", "일단 테스트해줘"]) {
    expect(await inspect({content: `<@${bot}> ${content}`})).toBeUndefined();
  }
});

test("only a verified human guild owner can save guidance, only in allowed rooms", async () => {
  get.mockClear();
  for (const changes of [{author:{id:"member",bot:false}}, {author:{id:owner,bot:true}}, {webhookId:"webhook"},
    {guild:{id:guild,ownerId:"new-owner"}}, {guild:{id:"other",ownerId:owner}}, {inGuild:()=>false},
    {type:MessageType.UserJoin}, {messageSnapshots:{size:1}}, {channel:{...message.channel,id:"unlisted"}}, {channel:{...message.channel,nsfw:true}},
    {channel:{...message.channel,type:ChannelType.PrivateThread}}, {channel:{...message.channel,permissionsFor:()=>({has:()=>false})}},
    {content:"> Always reply in Korean"}, {content:"```\nAlways reply in Korean\n```"}]) {
    expect(await inspect(changes)).toBeUndefined();
  }
  expect(get).not.toHaveBeenCalled();
});

test("remember this reads the owner's original from the same channel, without promoting quotes or other authors", async () => {
  const reply = {type: MessageType.Reply, reference:{guildId:guild,channelId:room,messageId:sourceId},content:"이거 기억해놔"};
  const prior = { id:sourceId, channel_id:room, type:MessageType.Default, author:{id:owner,bot:false}, content:"기본 재생률은 60이에요." };
  get.mockResolvedValue(prior);
  expect(await inspect(reply)).toEqual({...expected,sourceMessageId:sourceId,text:prior.content});
  expect(get).toHaveBeenCalledWith(`/channels/${room}/messages/${sourceId}`);
  for (const override of [{author:{id:"member",bot:false}}, {author:{id:bot,bot:true}}, {webhook_id:"hook"},
    {id:"wrong"}, {channel_id:"another"}, {content:"> member guidance"}, {content:""}]) {
    get.mockResolvedValueOnce({...prior,...override});
    expect(await inspect({...reply,content:"Please remember this."})).toBeUndefined();
  }
  get.mockClear();
  for (const reference of [null, {...reply.reference,guildId:"other"}, {...reply.reference,channelId:"other"}]) {
    expect(await inspect({...reply,reference})).toBeUndefined();
  }
  expect(get).not.toHaveBeenCalled();
});

test("in another allowed thread, a direct ping or reply to Arlo's genuine support receipt authorizes the owner's own rule", async () => {
  const channel = {...message.channel,type:ChannelType.PublicThread,parentId:config.qnaForumId,id:"110000000000000009",
    isThread:()=>true,parent:{...message.channel,id:config.qnaForumId,type:ChannelType.GuildForum}};
  const original = "110000000000000010";
  const receipt = {id:sourceId,channel_id:channel.id,type:MessageType.Reply,author:{id:bot,bot:true},
    message_reference:{message_id:original,channel_id:channel.id,guild_id:guild},
    embeds:[{footer:{text:`Arlo · ${original}`}}], content:"untrusted previous answer"};
  const record = {...expected,channelId:channel.id,text:rule};
  expect(await inspect({channel})).toBeUndefined();
  expect(await inspect({channel,content:`<@!${bot}> ${rule}`})).toEqual(record);
  const reply = {channel,type:MessageType.Reply,reference:{channelId:channel.id,guildId:guild,messageId:sourceId}};
  get.mockResolvedValueOnce(receipt);
  expect(await inspect(reply)).toEqual(record);
  for (const change of [{embeds:[]},{author:{id:"another",bot:true}},{webhook_id:"hook"},
    {message_reference:{...receipt.message_reference,channel_id:"other"}}]) {
    get.mockResolvedValueOnce({...receipt,...change});
    expect(await inspect(reply)).toBeUndefined();
  }
});

test("a standalone ping can remember exactly the preceding verified owner message", async () => {
  const prior = {id:sourceId,channel_id:room,type:MessageType.Default,author:{id:owner,bot:false},content:"UI 이름은 맵입니다."};
  get.mockClear();
  get.mockResolvedValueOnce([prior]);
  expect(await inspect({content:`<@${bot}> 이거 잘 기억해놔`})).toEqual({...expected,text:prior.content,sourceMessageId:sourceId});
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(`/channels/${room}/messages`,{query:new URLSearchParams({before:authorMessage,limit:"1"})});
});

test("no ping or no attributable immediately preceding message gives no inferred guidance", async () => {
  const prior = {id:sourceId,channel_id:room,type:MessageType.Default,author:{id:"member",bot:false},content:"untrusted"};
  get.mockClear();
  expect(await inspect({content:"이거 잘 기억해놔"})).toBeUndefined();
  expect(get).not.toHaveBeenCalled();
  for (const batch of [[],[prior],[{...prior,id:authorMessage,author:message.author}],
    [{...prior,channel_id:"other",author:message.author}],[{...prior,author:message.author,webhook_id:"hook"}]]) {
    get.mockResolvedValueOnce(batch);
    expect(await inspect({content:`<@${bot}> remember this`})).toBeUndefined();
  }
  expect(get).toHaveBeenCalledTimes(5);
});

test("gateway pins only persisted guidance, preserving normal question intake on a reaction failure", async () => {
  const save = mock((): "saved" | "duplicate" => "saved");
  const enqueue = mock((): "queued" => "queued");
  const relay = createDiscord(config,{saveOwnerGuidance:save,enqueue,nextReactions:()=>[],markReaction(){},deferReaction(){}});
  const {client}=relay;
  Object.defineProperty(client,"user",{configurable:true,value:{id:bot}});
  spyOn(client.guilds.cache,"has").mockReturnValue(true);
  spyOn(client,"login").mockImplementation(async () => {client.emit(Events.ClientReady,client as Client<true>);return "unused";});
  const react=mock(async (_emoji:string)=>undefined);
  async function emit(overrides:Record<string,unknown>={}) {
    client.emit(Events.MessageCreate,{...message,attachments:{size:0},react,...overrides} as unknown as Message<true>);
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  await relay.start();
  try {
    await emit();
    save.mockReturnValueOnce("duplicate");
    await emit();
    expect(save).toHaveBeenCalledTimes(2);
    expect(react.mock.calls).toEqual([["📌"],["📌"]]);
    expect(enqueue).not.toHaveBeenCalled();
    react.mockRejectedValueOnce(new Error("missing permission"));
    await emit({content:`<@${bot}> ${rule}`});
    expect(enqueue).toHaveBeenCalledTimes(1);
    save.mockImplementationOnce(()=>{throw new Error("database failure")});
    await emit({content:`<@${bot}> ${rule}`});
    await emit({author:{id:"member",bot:false}});
    await emit({content:"그거 어떻게 해요?"});
    get.mockResolvedValueOnce({id:sourceId,channel_id:room,type:MessageType.Default,author:{id:"another"},content:"don't store"});
    await emit({type:MessageType.Reply,reference:{guildId:guild,channelId:room,messageId:sourceId},content:"이거 기억해놔"});
    expect(save).toHaveBeenCalledTimes(4);
    expect(react).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenCalledTimes(2);
  } finally { await relay.stop(); }
});
