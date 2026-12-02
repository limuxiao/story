window.GameData = (function () {
  "use strict";

  var classes = {
    knight: {
      id: "knight",
      name: "剑侍",
      role: "前排 / 承伤控制",
      mark: "剑",
      accent: "#c58a3c",
      base: { hp: 280, atk: 28, def: 18, mdef: 10, speed: 1.05, crit: 0.05 },
      skills: [
        {
          id: "shield_bash",
          name: "盾击",
          cost: 20,
          cd: 6,
          type: "single",
          power: 1.45,
          effects: [{ type: "weaken", value: 0.2, duration: 4 }],
          desc: "单体物理伤害，降低目标攻击力 20%，持续 4 秒。",
        },
        {
          id: "guard_shield",
          name: "守护之盾",
          cost: 30,
          cd: 12,
          type: "shieldAlly",
          power: 1.8,
          desc: "为血量最低队友提供护盾。",
        },
        {
          id: "blade_storm",
          name: "剑刃风暴",
          cost: 40,
          cd: 15,
          type: "aoe",
          power: 0.82,
          hits: 3,
          desc: "对全部敌人造成三段物理伤害。",
        },
        {
          id: "iron_will",
          name: "钢铁意志",
          cost: 100,
          cd: 30,
          type: "ultimateKnight",
          power: 1.2,
          desc: "嘲讽敌人，提升全队防御并获得护盾。",
        },
      ],
    },
    mage: {
      id: "mage",
      name: "魔法师",
      role: "后排 / 元素范围",
      mark: "法",
      accent: "#c46d3c",
      base: { hp: 190, atk: 12, def: 8, mdef: 17, speed: 0.95, crit: 0.08, matk: 42 },
      skills: [
        {
          id: "fireball",
          name: "火球术",
          cost: 20,
          cd: 5,
          type: "singleMagic",
          power: 1.6,
          effects: [{ type: "burn", value: 7, duration: 4 }],
          desc: "火系单体伤害，附加灼烧。",
        },
        {
          id: "frost_nova",
          name: "冰霜新星",
          cost: 35,
          cd: 12,
          type: "aoeMagic",
          power: 1.05,
          effects: [{ type: "slow", value: 0.35, duration: 3 }],
          desc: "范围冰系伤害并减速。",
        },
        {
          id: "lightning_chain",
          name: "闪电链",
          cost: 30,
          cd: 9,
          type: "chainMagic",
          power: 0.95,
          bounces: 3,
          effects: [{ type: "shock", value: 0.1, duration: 3 }],
          desc: "在多个目标之间弹射，附加感电。",
        },
        {
          id: "arcane_surge",
          name: "奥术涌动",
          cost: 100,
          cd: 30,
          type: "ultimateMage",
          power: 2.1,
          desc: "范围奥术爆发，并为队伍回复少量生命。",
        },
      ],
    },
  };

  var heroTemplates = [
    { id: "alan", name: "阿伦", classId: "knight", title: "灰港守门人", color: "#a9682f" },
    { id: "elaine", name: "艾拉", classId: "mage", title: "秘法塔学徒", color: "#b95e36" },
    { id: "ronan", name: "罗恩", classId: "knight", title: "流亡剑士", color: "#8f6034" },
    { id: "mia", name: "米娅", classId: "mage", title: "沼泽术士", color: "#9a5a3f" },
  ];

  var enemies = {
    bone_walker: {
      id: "bone_walker",
      name: "骸骨行者",
      mark: "骨",
      color: "#8d877a",
      hp: 115,
      atk: 20,
      def: 8,
      mdef: 5,
      interval: 2.2,
      reward: { gold: 20, exp: 12 },
    },
    cave_slime: {
      id: "cave_slime",
      name: "腐蚀史莱姆",
      mark: "蚀",
      color: "#5c765f",
      hp: 92,
      atk: 17,
      def: 4,
      mdef: 8,
      interval: 2.5,
      reward: { gold: 18, exp: 10 },
    },
    ash_cultist: {
      id: "ash_cultist",
      name: "灰烬信徒",
      mark: "烬",
      color: "#8a4b3b",
      hp: 105,
      atk: 24,
      def: 6,
      mdef: 12,
      interval: 2.1,
      reward: { gold: 24, exp: 14 },
    },
    gate_captain: {
      id: "gate_captain",
      name: "墓门统领",
      mark: "将",
      color: "#7d3f2f",
      hp: 420,
      atk: 35,
      def: 16,
      mdef: 14,
      interval: 2.0,
      elite: true,
      reward: { gold: 130, exp: 70 },
    },
  };

  var equipmentTemplates = [
    {
      id: "rust_sword",
      name: "锈蚀长剑",
      slot: "weapon",
      quality: "优秀",
      stats: { atk: 7 },
      color: "#b9a27c",
    },
    {
      id: "apprentice_staff",
      name: "学徒法杖",
      slot: "weapon",
      quality: "优秀",
      stats: { matk: 9 },
      color: "#b27a55",
    },
    {
      id: "leather_armor",
      name: "铆钉皮甲",
      slot: "armor",
      quality: "优秀",
      stats: { hp: 45, def: 4 },
      color: "#8d7a5e",
    },
    {
      id: "rune_robe",
      name: "符文长袍",
      slot: "armor",
      quality: "优秀",
      stats: { hp: 30, mdef: 7 },
      color: "#7a6f63",
    },
    {
      id: "iron_ring",
      name: "铁环戒指",
      slot: "trinket",
      quality: "稀有",
      stats: { hp: 22, crit: 0.03 },
      color: "#7f8c93",
    },
    {
      id: "ember_charm",
      name: "余烬护符",
      slot: "trinket",
      quality: "稀有",
      stats: { matk: 5, atk: 3 },
      color: "#a65a3f",
    },
  ];

  var roomTypes = {
    battle: { id: "battle", name: "战斗房", mark: "战", desc: "清除房间内的敌人。" },
    elite: { id: "elite", name: "精英房", mark: "精", desc: "击败守门者，完成地下城。" },
    trap: { id: "trap", name: "机关房", mark: "机关", desc: "在陷阱中做出选择。" },
    event: { id: "event", name: "事件房", mark: "事件", desc: "遭遇随机事件。" },
    treasure: { id: "treasure", name: "宝藏房", mark: "宝", desc: "开启宝箱获取装备。" },
  };

  return {
    version: "1.0.0",
    classes: classes,
    heroTemplates: heroTemplates,
    enemies: enemies,
    equipmentTemplates: equipmentTemplates,
    roomTypes: roomTypes,
    dungeon: {
      id: "ash_cellar",
      name: "灰烬地窖",
      desc: "废弃教堂下方的古代墓室，深渊腐蚀正在扩散。",
      rooms: [
        { type: "battle", name: "回声走廊", enemies: ["bone_walker", "cave_slime"] },
        { type: "trap", name: "断桥机关" },
        { type: "event", name: "迷雾祭坛" },
        { type: "treasure", name: "遗忘宝库" },
        { type: "elite", name: "墓门大厅", enemies: ["gate_captain", "ash_cultist"] },
      ],
    },
    formulas: {
      defenseReduce: function (def) {
        return 100 / (100 + Math.max(0, def));
      },
      levelMultiplier: function (level) {
        return 1 + (level - 1) * 0.08;
      },
      enhanceCost: function (level) {
        return 35 + level * 25;
      },
    },
  };
})();
