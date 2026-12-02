window.GameEngine = (function () {
  "use strict";

  var D = window.GameData;
  var SAVE_KEY = "dungeon_hero_v1_save";
  var uidCounter = Date.now();

  function uid(prefix) {
    uidCounter += 1;
    return (prefix || "id") + "_" + uidCounter.toString(36);
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
  }

  function defaultSave(playerName) {
    var heroes = {};
    D.heroTemplates.forEach(function (template) {
      heroes[template.id] = {
        id: template.id,
        level: 1,
        exp: 0,
        equipment: { weapon: null, armor: null, trinket: null },
      };
    });
    return {
      version: D.version,
      player: {
        name: playerName || "无名冒险者",
        gold: 180,
        level: 1,
        exp: 0,
        runs: 0,
        wins: 0,
      },
      heroes: heroes,
      team: ["alan", "elaine", "ronan", "mia"],
      inventory: [
        createItem("rust_sword"),
        createItem("apprentice_staff"),
        createItem("leather_armor"),
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  function createItem(templateId) {
    var template = D.equipmentTemplates.find(function (item) {
      return item.id === templateId;
    }) || D.equipmentTemplates[0];
    return {
      uid: uid("item"),
      templateId: template.id,
      level: 0,
    };
  }

  function load() {
    try {
      var raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || data.version !== D.version || !data.player) return null;
      return data;
    } catch (err) {
      console.warn("读取存档失败", err);
      return null;
    }
  }

  function persist(save) {
    if (!save) return false;
    save.updatedAt = Date.now();
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(save));
      return true;
    } catch (err) {
      console.warn("保存失败", err);
      return false;
    }
  }

  function clear() {
    try {
      localStorage.removeItem(SAVE_KEY);
    } catch (err) {
      console.warn("清除存档失败", err);
    }
  }

  function getItem(save, itemUid) {
    if (!itemUid) return null;
    return save.inventory.find(function (item) {
      return item.uid === itemUid;
    }) || null;
  }

  function itemTemplate(item) {
    if (!item) return null;
    return D.equipmentTemplates.find(function (tpl) {
      return tpl.id === item.templateId;
    }) || null;
  }

  function itemBonus(item) {
    var tpl = itemTemplate(item);
    if (!tpl) return { stats: {} };
    var factor = 1 + item.level * 0.18;
    var stats = {};
    Object.keys(tpl.stats).forEach(function (key) {
      stats[key] = Math.round(tpl.stats[key] * factor * 100) / 100;
    });
    return Object.assign({}, tpl, { stats: stats });
  }

  function heroTemplate(heroId) {
    return D.heroTemplates.find(function (hero) {
      return hero.id === heroId;
    });
  }

  function classConfig(heroId) {
    var template = heroTemplate(heroId);
    return template ? D.classes[template.classId] : D.classes.knight;
  }

  function heroStats(save, heroId) {
    var hero = save.heroes[heroId];
    var template = heroTemplate(heroId);
    var cls = classConfig(heroId);
    if (!hero || !template || !cls) return null;

    var levelFactor = D.formulas.levelMultiplier(hero.level);
    var stats = {
      hp: Math.round(cls.base.hp * levelFactor),
      atk: Math.round(cls.base.atk * levelFactor),
      def: Math.round(cls.base.def * levelFactor),
      mdef: Math.round(cls.base.mdef * levelFactor),
      speed: cls.base.speed,
      crit: cls.base.crit,
      matk: Math.round((cls.base.matk || 0) * levelFactor),
    };

    Object.keys(hero.equipment).forEach(function (slot) {
      var item = getItem(save, hero.equipment[slot]);
      var bonus = itemBonus(item);
      Object.keys(bonus.stats).forEach(function (key) {
        stats[key] = (stats[key] || 0) + bonus.stats[key];
      });
    });
    return stats;
  }

  function addInventoryItem(save, templateId) {
    var item = createItem(templateId);
    save.inventory.push(item);
    return item;
  }

  function equipItem(save, heroId, itemUid) {
    var item = getItem(save, itemUid);
    if (!item) return { ok: false, message: "装备不存在。" };
    var tpl = itemTemplate(item);
    var hero = save.heroes[heroId];
    if (!hero || !tpl) return { ok: false, message: "角色或装备配置异常。" };

    var previous = hero.equipment[tpl.slot] || null;
    if (previous === itemUid) {
      hero.equipment[tpl.slot] = null;
      return { ok: true, message: "已卸下 " + tpl.name };
    }

    Object.keys(save.heroes).forEach(function (hid) {
      var slots = save.heroes[hid].equipment;
      Object.keys(slots).forEach(function (slot) {
        if (slots[slot] === itemUid) slots[slot] = null;
      });
    });

    hero.equipment[tpl.slot] = itemUid;
    return { ok: true, message: "已装备 " + tpl.name };
  }

  function enhanceItem(save, itemUid) {
    var item = getItem(save, itemUid);
    if (!item) return { ok: false, message: "装备不存在。" };
    var cost = D.formulas.enhanceCost(item.level);
    if (save.player.gold < cost) {
      return { ok: false, message: "金币不足，需要 " + cost + " 金币。" };
    }
    if (item.level >= 5) {
      return { ok: false, message: "V1.0 强化上限为 +5。" };
    }
    save.player.gold -= cost;
    item.level += 1;
    return { ok: true, message: "强化成功，装备已到 +" + item.level };
  }

  function grantExp(save, amount) {
    save.player.exp += amount;
    while (save.player.exp >= save.player.level * 120 + 80) {
      save.player.exp -= save.player.level * 120 + 80;
      save.player.level += 1;
      save.player.gold += 50;
    }
    save.team.forEach(function (heroId) {
      var hero = save.heroes[heroId];
      if (!hero) return;
      hero.exp += Math.round(amount * 0.8);
      while (hero.exp >= hero.level * 90 + 60 && hero.level < 30) {
        hero.exp -= hero.level * 90 + 60;
        hero.level += 1;
      }
    });
  }

  function generateRun() {
    var rooms = D.dungeon.rooms.map(function (room, index) {
      return {
        index: index,
        type: room.type,
        name: room.name,
        enemies: room.enemies ? room.enemies.slice() : [],
        cleared: false,
        explored: false,
      };
    });
    return {
      dungeonId: D.dungeon.id,
      rooms: rooms,
      current: 0,
      exploration: 0,
      goldEarned: 0,
      itemsEarned: 0,
      status: "active",
      startedAt: Date.now(),
    };
  }

  function rewardForRoom(room, run) {
    var depth = room.index + 1;
    var base = room.type === "elite" ? 90 : room.type === "treasure" ? 45 : 28;
    var gold = Math.round(base * (1 + depth * 0.18) * rand(0.9, 1.25));
    var exp = Math.round(gold * 0.6);
    var items = [];
    var chance = room.type === "elite" ? 1 : room.type === "treasure" ? 0.85 : 0.28;
    if (Math.random() < chance) {
      items.push(pick(D.equipmentTemplates).id);
      if (room.type === "elite" && Math.random() < 0.5) {
        items.push(pick(D.equipmentTemplates).id);
      }
    }
    run.goldEarned += gold;
    run.itemsEarned += items.length;
    return { gold: gold, exp: exp, items: items };
  }

  function createEnemyUnit(enemyId, depth) {
    var base = D.enemies[enemyId];
    var scale = 1 + Math.max(0, depth - 1) * 0.06;
    var hpBoost = base.elite ? 2.8 : 5.5;
    var atkBoost = base.elite ? 0.7 : 1;
    return {
      uid: uid("enemy"),
      side: "enemy",
      refId: enemyId,
      name: base.name,
      mark: base.mark,
      color: base.color,
      elite: !!base.elite,
      stats: {
        hp: Math.round(base.hp * scale * hpBoost),
        atk: Math.round(base.atk * scale * atkBoost),
        def: Math.round(base.def * scale),
        mdef: Math.round(base.mdef * scale),
        speed: base.elite ? 0.95 : 1,
        matk: 0,
        crit: 0.04,
      },
      reward: base.reward,
    };
  }

  function createHeroUnit(save, heroId) {
    var template = heroTemplate(heroId);
    var cls = classConfig(heroId);
    return {
      uid: "hero_" + heroId,
      side: "hero",
      refId: heroId,
      name: template.name,
      mark: cls.mark,
      color: template.color,
      className: cls.name,
      classId: cls.id,
      stats: heroStats(save, heroId),
    };
  }

  function makeBattleUnit(unitData) {
    return Object.assign({}, unitData, {
      hp: unitData.stats.hp,
      maxHp: unitData.stats.hp,
      shield: 0,
      energy: unitData.side === "hero" ? 20 : 0,
      statuses: [],
      cooldowns: {},
      nextAttack: unitData.side === "hero" ? rand(0.5, 1.2) : rand(0.9, 1.8),
      alive: true,
    });
  }

  function Battle(options) {
    this.save = options.save;
    this.room = options.room;
    this.run = options.run;
    this.heroes = options.team.map(function (heroId) {
      return makeBattleUnit(createHeroUnit(options.save, heroId));
    });
    this.enemies = options.room.enemies.map(function (enemyId) {
      return makeBattleUnit(createEnemyUnit(enemyId, options.room.index + 1));
    });
    this.targetEnemyId = this.enemies[0] ? this.enemies[0].uid : null;
    this.elapsed = 0;
    this.ended = false;
    this.result = null;
    this.onLog = options.onLog || function () {};
    this.onDamage = options.onDamage || function () {};
    this.onDeath = options.onDeath || function () {};
    this.onEnd = options.onEnd || function () {};
    this.log("战斗开始：" + options.room.name);
  }

  Battle.prototype.log = function (text, kind) {
    this.onLog({ text: text, kind: kind || "info", time: this.elapsed });
  };

  Battle.prototype.allies = function (side) {
    return side === "hero" ? this.heroes : this.enemies;
  };

  Battle.prototype.findUnit = function (uid) {
    return (
      this.heroes.find(function (unit) {
        return unit.uid === uid;
      }) ||
      this.enemies.find(function (unit) {
        return unit.uid === uid;
      })
    );
  };

  Battle.prototype.aliveUnits = function (side) {
    return this.allies(side).filter(function (unit) {
      return unit.alive;
    });
  };

  Battle.prototype.statusValue = function (unit, type) {
    var found = unit.statuses.find(function (status) {
      return status.type === type;
    });
    return found ? found.value : 0;
  };

  Battle.prototype.addStatus = function (unit, type, value, duration) {
    var existing = unit.statuses.find(function (status) {
      return status.type === type;
    });
    if (existing) {
      existing.value = Math.max(existing.value, value);
      existing.duration = Math.max(existing.duration, duration);
    } else {
      unit.statuses.push({ type: type, value: value, duration: duration });
    }
  };

  Battle.prototype.pickEnemyTarget = function () {
    var target = this.findUnit(this.targetEnemyId);
    if (target && target.alive) return target;
    var alive = this.aliveUnits("enemy");
    this.targetEnemyId = alive.length ? alive[0].uid : null;
    return alive[0] || null;
  };

  Battle.prototype.pickHeroTarget = function (attacker) {
    var taunter = this.aliveUnits("hero").find(function (unit) {
      return unit.statuses.some(function (status) {
        return status.type === "taunt";
      });
    });
    if (taunter) return taunter;
    var alive = this.aliveUnits("hero");
    if (!alive.length) return null;
    return alive.slice().sort(function (a, b) {
      return a.hp / a.maxHp - b.hp / b.maxHp;
    })[0];
  };

  Battle.prototype.applyDamage = function (target, rawAmount, kind, source) {
    if (!target || !target.alive) return 0;
    var amount = Math.max(1, Math.floor(rawAmount));
    var absorbed = Math.min(target.shield, amount);
    target.shield -= absorbed;
    amount -= absorbed;
    target.hp = Math.max(0, target.hp - amount);
    this.onDamage({
      targetUid: target.uid,
      amount: amount + absorbed,
      absorbed: absorbed,
      kind: kind,
      sourceUid: source ? source.uid : null,
    });
    if (target.hp <= 0) {
      target.alive = false;
      this.log(target.name + " 倒下了", target.side === "enemy" ? "good" : "bad");
      this.onDeath({ uid: target.uid, side: target.side });
      if (source && source.side === "hero") source.energy = Math.min(100, source.energy + 15);
      this.checkEnd();
    }
    return amount;
  };

  Battle.prototype.calcDamage = function (attacker, target, power, magic) {
    var attack = magic ? attacker.stats.matk || attacker.stats.atk : attacker.stats.atk;
    attack *= 1 - this.statusValue(attacker, "weaken");
    var defense = magic ? target.stats.mdef : target.stats.def;
    defense *= 1 + this.statusValue(target, "defUp");
    var damage = attack * power * D.formulas.defenseReduce(defense);
    var critChance = attacker.stats.crit || 0;
    if (Math.random() < critChance) damage *= 1.6;
    if (this.statusValue(target, "shock") > 0) damage *= 1.1;
    return damage;
  };

  Battle.prototype.basicAttack = function (attacker) {
    if (!attacker.alive || this.ended) return;
    var target =
      attacker.side === "hero" ? this.pickEnemyTarget() : this.pickHeroTarget(attacker);
    if (!target) return;
    var magic = attacker.classId === "mage";
    var damage = this.calcDamage(attacker, target, 1, magic);
    this.applyDamage(target, damage, magic ? "magic" : "physical", attacker);
    attacker.energy = Math.min(100, attacker.energy + 10);
    target.energy = Math.min(100, target.energy + 5);
    this.log(attacker.name + " 普攻 " + target.name, "small");
  };

  Battle.prototype.applyEffects = function (target, effects, source) {
    if (!effects || !target || !target.alive) return;
    effects.forEach(function (effect) {
      if (effect.type === "burn") {
        this.addStatus(target, "burn", effect.value, effect.duration);
      } else if (effect.type === "slow") {
        this.addStatus(target, "slow", effect.value, effect.duration);
      } else if (effect.type === "weaken") {
        this.addStatus(target, "weaken", effect.value, effect.duration);
      } else if (effect.type === "shock") {
        this.addStatus(target, "shock", effect.value, effect.duration);
      }
    }, this);
  };

  Battle.prototype.useSkill = function (heroUid, skillId) {
    if (this.ended) return { ok: false, message: "战斗已结束。" };
    var hero = this.findUnit(heroUid);
    if (!hero || !hero.alive || hero.side !== "hero") {
      return { ok: false, message: "角色不可行动。" };
    }
    var cls = D.classes[hero.classId];
    var skill = cls.skills.find(function (item) {
      return item.id === skillId;
    });
    if (!skill) return { ok: false, message: "技能不存在。" };
    if ((hero.cooldowns[skillId] || 0) > 0) {
      return { ok: false, message: "技能冷却中。" };
    }
    if (hero.energy < skill.cost) {
      return { ok: false, message: "能量不足。" };
    }

    hero.energy -= skill.cost;
    hero.cooldowns[skillId] = skill.cd;
    var enemies = this.aliveUnits("enemy");
    var heroAllies = this.aliveUnits("hero");
    var i;

    if (skill.type === "single" || skill.type === "singleMagic") {
      var target = this.pickEnemyTarget();
      if (!target) return { ok: false, message: "没有目标。" };
      var magic = skill.type === "singleMagic";
      this.applyDamage(target, this.calcDamage(hero, target, skill.power, magic), magic ? "magic" : "physical", hero);
      this.applyEffects(target, skill.effects, hero);
    } else if (skill.type === "aoe" || skill.type === "aoeMagic") {
      var isMagic = skill.type === "aoeMagic";
      enemies.forEach(function (enemy) {
        var hits = skill.hits || 1;
        for (var h = 0; h < hits; h += 1) {
          this.applyDamage(enemy, this.calcDamage(hero, enemy, skill.power, isMagic), isMagic ? "magic" : "physical", hero);
          if (!enemy.alive) break;
        }
        this.applyEffects(enemy, skill.effects, hero);
      }, this);
    } else if (skill.type === "shieldAlly") {
      var weakest = heroAllies.slice().sort(function (a, b) {
        return a.hp / a.maxHp - b.hp / b.maxHp;
      })[0];
      if (weakest) {
        weakest.shield += Math.round(hero.stats.hp * 0.28);
        this.log(hero.name + " 为 " + weakest.name + " 展开护盾", "good");
      }
    } else if (skill.type === "chainMagic") {
      var chainTargets = enemies.slice(0, skill.bounces || 3);
      chainTargets.forEach(function (enemy) {
        this.applyDamage(enemy, this.calcDamage(hero, enemy, skill.power, true), "magic", hero);
        this.applyEffects(enemy, skill.effects, hero);
      }, this);
    } else if (skill.type === "ultimateKnight") {
      heroAllies.forEach(function (ally) {
        ally.shield += Math.round(ally.stats.hp * 0.2);
        this.addStatus(ally, "defUp", 0.35, 8);
      }, this);
      this.addStatus(hero, "taunt", 1, 5);
      enemies.forEach(function (enemy) {
        this.applyDamage(enemy, this.calcDamage(hero, enemy, skill.power, false), "physical", hero);
      }, this);
    } else if (skill.type === "ultimateMage") {
      enemies.forEach(function (enemy) {
        this.applyDamage(enemy, this.calcDamage(hero, enemy, skill.power, true), "magic", hero);
      }, this);
      heroAllies.forEach(function (ally) {
        ally.hp = Math.min(ally.maxHp, ally.hp + Math.round(ally.maxHp * 0.12));
      });
    }

    this.log(hero.name + " 释放 " + skill.name, "skill");
    this.checkEnd();
    return { ok: true, message: skill.name };
  };

  Battle.prototype.tick = function (dt) {
    if (this.ended) return;
    this.elapsed += dt;

    [this.heroes, this.enemies].forEach(function (group) {
      group.forEach(function (unit) {
        if (!unit.alive) return;
        Object.keys(unit.cooldowns).forEach(function (key) {
          unit.cooldowns[key] = Math.max(0, unit.cooldowns[key] - dt);
        });
        unit.statuses.forEach(function (status) {
          status.duration -= dt;
          if (status.type === "burn") {
            var before = unit.hp;
            unit.hp = Math.max(0, unit.hp - status.value * dt);
            if (before !== unit.hp && Math.random() < dt * 2) {
              this.onDamage({ targetUid: unit.uid, amount: 1, absorbed: 0, kind: "burn", sourceUid: null });
            }
          }
        }, this);
        unit.statuses = unit.statuses.filter(function (status) {
          return status.duration > 0;
        });
        if (unit.hp <= 0) {
          unit.hp = 0;
          unit.alive = false;
          this.log(unit.name + " 倒下了", unit.side === "enemy" ? "good" : "bad");
          this.onDeath({ uid: unit.uid, side: unit.side });
        }
      }, this);
    }, this);

    [this.heroes, this.enemies].forEach(function (group) {
      group.forEach(function (unit) {
        if (!unit.alive || this.elapsed < unit.nextAttack) return;
        var slow = this.statusValue(unit, "slow");
        var speed = Math.max(0.35, unit.stats.speed * (1 - slow));
        unit.nextAttack = this.elapsed + 1.65 / speed;
        this.basicAttack(unit);
      }, this);
    }, this);

    this.checkEnd();
  };

  Battle.prototype.checkEnd = function () {
    if (this.ended) return;
    var heroesAlive = this.aliveUnits("hero").length > 0;
    var enemiesAlive = this.aliveUnits("enemy").length > 0;
    if (!enemiesAlive) {
      this.ended = true;
      this.result = "win";
      this.log("房间清空", "good");
      this.onEnd("win");
    } else if (!heroesAlive) {
      this.ended = true;
      this.result = "lose";
      this.log("队伍全灭", "bad");
      this.onEnd("lose");
    }
  };

  Battle.prototype.snapshot = function () {
    return {
      elapsed: this.elapsed,
      ended: this.ended,
      targetEnemyId: this.targetEnemyId,
      heroes: this.heroes.map(function (unit) {
        return {
          uid: unit.uid,
          name: unit.name,
          mark: unit.mark,
          className: unit.className,
          color: unit.color,
          hp: Math.round(unit.hp),
          maxHp: unit.maxHp,
          shield: Math.round(unit.shield),
          energy: Math.round(unit.energy),
          alive: unit.alive,
          statuses: unit.statuses.map(function (s) {
            return { type: s.type, duration: Math.max(0, Math.round(s.duration * 10) / 10) };
          }),
          cooldowns: Object.assign({}, unit.cooldowns),
        };
      }),
      enemies: this.enemies.map(function (unit) {
        return {
          uid: unit.uid,
          name: unit.name,
          mark: unit.mark,
          color: unit.color,
          hp: Math.round(unit.hp),
          maxHp: unit.maxHp,
          alive: unit.alive,
          elite: unit.elite,
          statuses: unit.statuses.map(function (s) {
            return { type: s.type, duration: Math.max(0, Math.round(s.duration * 10) / 10) };
          }),
        };
      }),
    };
  };

  function resolveRoomChoice(save, run, room, choice) {
    var reward = { gold: 0, exp: 0, items: [], text: "" };
    if (room.type === "trap") {
      if (choice === "careful") {
        reward.text = "你挪开松动的地砖，避开落石。探索度提升。";
        run.exploration += 8;
        reward.gold = 12;
      } else {
        reward.text = "你冲过断桥，受到少量伤害，但拿到隐藏补给。";
        run.exploration += 4;
        reward.gold = 38;
      }
    } else if (room.type === "event") {
      if (choice === "altar") {
        reward.text = "祭坛回应了你的献祭，古代符文化作金币。";
        reward.gold = 55;
        run.exploration += 6;
      } else if (choice === "rest") {
        reward.text = "你在迷雾中短暂休整，恢复了队伍状态。";
        reward.exp = 20;
        run.exploration += 4;
      } else {
        reward.text = "你选择不触碰祭坛，安全地绕过房间。";
        reward.gold = 15;
      }
    } else if (room.type === "treasure") {
      reward = rewardForRoom(room, run);
      reward.text = "宝箱开启：获得金币与装备。";
      run.exploration += 10;
    }
    return reward;
  }

  return {
    version: D.version,
    defaultSave: defaultSave,
    load: load,
    persist: persist,
    clear: clear,
    uid: uid,
    createItem: createItem,
    getItem: getItem,
    itemTemplate: itemTemplate,
    itemBonus: itemBonus,
    heroTemplate: heroTemplate,
    classConfig: classConfig,
    heroStats: heroStats,
    addInventoryItem: addInventoryItem,
    equipItem: equipItem,
    enhanceItem: enhanceItem,
    grantExp: grantExp,
    generateRun: generateRun,
    rewardForRoom: rewardForRoom,
    resolveRoomChoice: resolveRoomChoice,
    Battle: Battle,
  };
})();
