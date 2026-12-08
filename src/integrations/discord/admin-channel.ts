import { OverwriteType, PermissionFlagsBits, type TextChannel } from "discord.js";

export function adminOnlyChannel(room: TextChannel, guildId: string, ownerId: string, botId: string, channelId?: string) {
  const { Administrator, ViewChannel } = PermissionFlagsBits;
  const overwrites = room.permissionOverwrites.cache;
  if (room.guildId !== guildId || room.guild.ownerId !== ownerId || room.id !== channelId ||
      room.guild.roles.everyone.permissions.has(Administrator) || !overwrites.get(guildId)?.deny.has(ViewChannel)) return false;
  return overwrites.every(rule => {
    if (!rule.allow.has(ViewChannel)) return true;
    if (rule.type === OverwriteType.Member) return rule.id === ownerId || rule.id === botId;
    const role = room.guild.roles.cache.get(rule.id);
    return role?.permissions.has(Administrator) === true || role?.tags?.botId === botId;
  });
}
