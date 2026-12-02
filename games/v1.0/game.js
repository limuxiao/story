(function () {
  "use strict";

  var D = window.GameData;
  var E = window.GameEngine;

  var save = E.load();
  var run = null;
  var battle = null;
  var battleHandled = false;
  var activeHeroUid = null;
  var targetEnemyUid = null;
  var selectedSlot = 0;
  var selectedGearHeroId = "alan";
  var selectedItemUid = null;
  var lastReward = null;
  var rafId = null;
  var lastFrame = 0;
  var lastAutoSkill = 0;
  var toastTimer = null;
  var modalAction = null;

  function $(id) {
    return document.getElementById(id);
  }

  function screens() {
    return Array.prototype.slice.call(document.querySelectorAll(".screen"));
  }

  function showScreen(name) {
    if (battle && name !== "battle") {
      stopBattleLoop();
      battle = null;
    }
    screens().forEach(function (screen) {
      screen.classList.toggle("active", screen.id === "screen-" + name);
    });
    var topbar = $("topbar");
    topbar.classList.toggle("hidden", name === "title" || name === "result");
    Array.prototype.forEach.call(document.querySelectorAll(".nav-btn[data-nav]"), function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-nav") === name);
    });
    if (name === "hall") renderHall();
    if (name === "formation") renderFormation();
    if (name === "gear") renderGear();
    if (name === "dungeon") renderDungeon();
    renderTop();
  }

  function toast(message) {
    var node = $("toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      node.classList.remove("show");
    }, 1800);
  }

  function openModal(title, text, action) {
    $("modalTitle").textContent = title;
    $("modalText").textContent = text;
    modalAction = action;
    $("modal").classList.remove("hidden");
  }

  function closeModal() {
    $("modal").classList.add("hidden");
    modalAction = null;
  }

  function persist() {
    if (!E.persist(save)) toast("存档失败，请检查浏览器存储权限");
  }

  function renderTop() {
    if (!save) return;
    $("topName").textContent = save.player.name;
    $("topLevel").textContent = save.player.level;
    $("topGold").textContent = save.player.gold;
    $("btnContinue").disabled = !save;
    $("btnContinue").textContent = save ? "继续冒险" : "暂无存档";
  }

  function renderHall() {
    if (!save) return;
    $("statRuns").textContent = save.player.runs;
    $("statWins").textContent = save.player.wins;
    $("statLevel").textContent = save.player.level;
    $("statBag").textContent = save.inventory.length;

    $("hallTeam").innerHTML = save.team
      .map(function (heroId, index) {
        var hero = save.heroes[heroId];
        var template = E.heroTemplate(heroId);
        var cls = E.classConfig(heroId);
        var stats = E.heroStats(save, heroId);
        var row = index < 2 ? "前排" : "后排";
        return (
          '<div class="hero-card">' +
          '<div class="hero-mark">' + cls.mark + "</div>" +
          "<div><b>" + template.name + " <span class=\"small\">Lv " + hero.level + "</span></b>" +
          "<small>" + cls.name + " · " + row + " · " + template.title + "</small>" +
          '<div class="hp-line"><i style="width:100%"></i></div>' +
          '<div class="small">HP ' + stats.hp + " / ATK " + stats.atk + " / MATK " + stats.matk + "</div>" +
          "</div></div>"
        );
      })
      .join("");
  }

  function renderFormation() {
    var slotLabels = ["前排 1", "前排 2", "后排 1", "后排 2"];
    $("formationSlots").innerHTML = save.team
      .map(function (heroId, index) {
        var template = E.heroTemplate(heroId);
        var cls = E.classConfig(heroId);
        return (
          '<div class="slot-card ' + (selectedSlot === index ? "selected" : "") + '" data-slot="' + index + '" tabindex="0">' +
          '<span class="row-tag">' + slotLabels[index] + "</span>" +
          '<div class="hero-mark">' + cls.mark + "</div>" +
          "<b>" + template.name + "</b><br>" +
          '<span class="small">' + cls.name + " · Lv " + save.heroes[heroId].level + "</span>" +
          "</div>"
        );
      })
      .join("");

    $("rosterList").innerHTML = D.heroTemplates
      .map(function (template) {
        var cls = D.classes[template.classId];
        var assigned = save.team.indexOf(template.id) >= 0;
        return (
          '<div class="roster-item ' + (assigned ? "assigned" : "") + '" data-hero="' + template.id + '">' +
          '<div class="roster-mark">' + cls.mark + "</div>" +
          "<div><b>" + template.name + "</b><br><small>" + cls.name + " · " + template.title + "</small></div>" +
          "<span class=\"small\">" + (assigned ? "已上阵" : "指派") + "</span>" +
          "</div>"
        );
      })
      .join("");

    Array.prototype.forEach.call(document.querySelectorAll(".slot-card"), function (node) {
      node.addEventListener("click", function () {
        selectedSlot = Number(node.getAttribute("data-slot"));
        renderFormation();
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll(".roster-item"), function (node) {
      node.addEventListener("click", function () {
        var heroId = node.getAttribute("data-hero");
        var existingIndex = save.team.indexOf(heroId);
        if (existingIndex >= 0) {
          selectedSlot = existingIndex;
          renderFormation();
          toast("该角色已在阵位 " + (existingIndex + 1));
          return;
        }
        save.team[selectedSlot] = heroId;
        persist();
        renderFormation();
        toast("已调整编队");
      });
    });
  }

  function renderGear() {
    $("gearHeroTabs").innerHTML = save.team
      .map(function (heroId) {
        var template = E.heroTemplate(heroId);
        return (
          '<button data-hero="' + heroId + '" class="' + (selectedGearHeroId === heroId ? "active" : "") + '">' +
          template.name +
          "</button>"
        );
      })
      .join("");

    var hero = save.heroes[selectedGearHeroId];
    var slotNames = { weapon: "武器", armor: "护甲", trinket: "饰品" };
    $("gearSlots").innerHTML = Object.keys(hero.equipment)
      .map(function (slot) {
        var item = E.getItem(save, hero.equipment[slot]);
        var bonus = E.itemBonus(item);
        var title = item ? bonus.name + " +" + item.level : "未装备";
        return (
          '<div class="gear-slot ' + (item ? "" : "empty") + '" data-slot="' + slot + '" data-uid="' + (item ? item.uid : "") + '">' +
          "<span>" + slotNames[slot] + " · <b>" + title + "</b></span>" +
          '<span class="small">' + (item ? statText(bonus.stats) : "点击背包装备") + "</span>" +
          "</div>"
        );
      })
      .join("");

    $("bagCount").textContent = save.inventory.length + " 件";
    $("gearInventory").innerHTML = save.inventory.length
      ? save.inventory
          .map(function (item) {
            var bonus = E.itemBonus(item);
            return (
              '<div class="inventory-item ' + (selectedItemUid === item.uid ? "selected" : "") + '" data-uid="' + item.uid + '">' +
              '<div class="inventory-mark">' + slotMark(bonus.slot) + "</div>" +
              "<div><b>" + bonus.name + " +" + item.level + "</b><br><small>" + bonus.quality + " · " + statText(bonus.stats) + "</small></div>" +
              '<span class="small">选择</span>' +
              "</div>"
            );
          })
          .join("")
      : '<div class="gear-detail empty">背包为空。探索地下城可获得装备。</div>';

    renderGearDetail();

    Array.prototype.forEach.call(document.querySelectorAll("#gearHeroTabs button"), function (node) {
      node.addEventListener("click", function () {
        selectedGearHeroId = node.getAttribute("data-hero");
        selectedItemUid = null;
        renderGear();
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll(".gear-slot"), function (node) {
      node.addEventListener("click", function () {
        var itemUid = node.getAttribute("data-uid");
        if (!itemUid) return;
        var result = E.equipItem(save, selectedGearHeroId, itemUid);
        if (result.ok) {
          persist();
          toast(result.message);
        } else toast(result.message);
        renderGear();
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll(".inventory-item"), function (node) {
      node.addEventListener("click", function () {
        selectedItemUid = node.getAttribute("data-uid");
        renderGear();
      });
    });

    var enhanceBtn = $("btnEnhance");
    if (enhanceBtn) {
      enhanceBtn.addEventListener("click", function () {
        var result = E.enhanceItem(save, selectedItemUid);
        if (result.ok) {
          persist();
          renderTop();
          renderGear();
        }
        toast(result.message);
      });
    }
  }

  function renderGearDetail() {
    var node = $("gearDetail");
    var item = E.getItem(save, selectedItemUid);
    if (!item) {
      node.className = "gear-detail empty";
      node.textContent = "选择一件装备查看详情";
      return;
    }
    var bonus = E.itemBonus(item);
    node.className = "gear-detail";
    node.innerHTML =
      "<h3>" + bonus.name + " +" + item.level + "</h3>" +
      '<div class="stat-row">' +
      Object.keys(bonus.stats)
        .map(function (key) {
          return '<span class="stat-chip">' + statName(key) + " +" + bonus.stats[key] + "</span>";
        })
        .join("") +
      "</div>" +
      '<div class="small">' + bonus.quality + " · " + slotNames(bonus.slot) + "</div>" +
      '<div class="room-actions"><button id="btnEquip" class="secondary">装备给当前角色</button>' +
      '<button id="btnEnhance" class="primary">强化 · ' + D.formulas.enhanceCost(item.level) + " 金</button></div>";

    $("btnEquip").addEventListener("click", function () {
      var result = E.equipItem(save, selectedGearHeroId, selectedItemUid);
      toast(result.message);
      if (result.ok) {
        persist();
        renderGear();
      }
    });
  }

  function slotNames(slot) {
    return { weapon: "武器", armor: "护甲", trinket: "饰品" }[slot] || slot;
  }

  function slotMark(slot) {
    return { weapon: "刃", armor: "甲", trinket: "饰" }[slot] || "装";
  }

  function statName(key) {
    return {
      hp: "生命",
      atk: "物攻",
      matk: "魔攻",
      def: "物防",
      mdef: "魔防",
      crit: "暴击",
      speed: "速度",
    }[key] || key;
  }

  function statText(stats) {
    return Object.keys(stats)
      .map(function (key) {
        var value = stats[key];
        if (key === "crit") value = Math.round(value * 100) + "%";
        return statName(key) + " +" + value;
      })
      .join(" · ");
  }

  function startRun() {
    run = E.generateRun();
    save.player.runs += 1;
    lastReward = null;
    persist();
    showScreen("dungeon");
    toast("进入地下城：灰烬地窖");
  }

  function renderDungeon() {
    if (!run || run.status !== "active") {
      $("roomList").innerHTML = '<div class="small">暂无进行中的探索。</div>';
      $("roomPanel").innerHTML = '<p>返回大厅开始新的探索。</p><div class="room-actions"><button class="primary" data-nav="hall">返回大厅</button></div>';
      bindNavButtons();
      return;
    }

    $("runExploration").textContent = run.exploration + "%";
    $("runExplorationBar").style.width = Math.min(100, run.exploration) + "%";

    $("roomList").innerHTML = run.rooms
      .map(function (room, index) {
        var type = D.roomTypes[room.type];
        var state = room.cleared ? "cleared" : index === run.current ? "current" : "locked";
        var status = room.cleared ? "已清理" : index === run.current ? "当前" : "未解锁";
        return (
          '<div class="room-item ' + state + '" data-index="' + index + '">' +
          '<div class="room-mark">' + type.mark + "</div>" +
          "<div><b>" + (index + 1) + ". " + room.name + "</b><br><small>" + type.name + "</small></div>" +
          '<span class="small">' + status + "</span>" +
          "</div>"
        );
      })
      .join("");

    renderRoomPanel();
  }

  function renderRoomPanel() {
    var room = run.rooms[run.current];
    if (!room) return;
    var type = D.roomTypes[room.type];

    if (lastReward && lastReward.roomIndex === room.index - 1) {
      $("roomPanel").innerHTML =
        '<div class="eyebrow">ROOM CLEARED</div>' +
        "<h3>房间奖励</h3>" +
        '<div class="reward-line">' + lastReward.text + "</div>" +
        '<div class="stat-row">' +
        '<span class="stat-chip">金币 +' + lastReward.gold + "</span>" +
        '<span class="stat-chip">经验 +' + lastReward.exp + "</span>" +
        lastReward.items.map(function (name) {
          return '<span class="stat-chip">' + name + "</span>";
        }).join("") +
        "</div>" +
        '<button id="btnRoomContinue" class="primary">继续前进</button>';
      $("btnRoomContinue").addEventListener("click", function () {
        lastReward = null;
        renderDungeon();
      });
      return;
    }

    var actions = "";
    if (room.type === "battle" || room.type === "elite") {
      actions = '<button id="btnEnterRoom" class="primary">进入战斗</button>';
    } else if (room.type === "trap") {
      actions =
        '<button class="secondary choice-btn" data-choice="careful">谨慎通过</button>' +
        '<button class="primary choice-btn" data-choice="rush">强行冲刺</button>';
    } else if (room.type === "event") {
      actions =
        '<button class="secondary choice-btn" data-choice="altar">触碰祭坛</button>' +
        '<button class="secondary choice-btn" data-choice="rest">短暂休整</button>' +
        '<button class="primary choice-btn" data-choice="leave">绕开房间</button>';
    } else if (room.type === "treasure") {
      actions = '<button id="btnEnterRoom" class="primary">开启宝箱</button>';
    }

    $("roomPanel").innerHTML =
      '<div class="eyebrow">' + type.name + "</div>" +
      "<h3>" + room.name + "</h3>" +
      "<p>" + type.desc + "</p>" +
      (room.enemies.length
        ? '<div class="stat-row">' + room.enemies.map(function (enemyId) {
            return '<span class="stat-chip">' + D.enemies[enemyId].name + "</span>";
          }).join("") + "</div>"
        : "") +
      '<div class="room-actions">' + actions + "</div>";

    var enterBtn = $("btnEnterRoom");
    if (enterBtn) {
      enterBtn.addEventListener("click", function () {
        if (room.type === "treasure") resolveRoom("open");
        else startBattle(room);
      });
    }

    Array.prototype.forEach.call(document.querySelectorAll(".choice-btn"), function (node) {
      node.addEventListener("click", function () {
        resolveRoom(node.getAttribute("data-choice"));
      });
    });
  }

  function resolveRoom(choice) {
    var room = run.rooms[run.current];
    var reward = E.resolveRoomChoice(save, run, room, choice);
    grantReward(reward, room);
    room.cleared = true;
    run.exploration = Math.min(100, run.exploration + (reward.exploration || 0));
    run.current += 1;
    persist();
    if (run.current >= run.rooms.length) {
      completeRun();
      return;
    }
    showScreen("dungeon");
    toast("房间完成");
  }

  function grantReward(reward, room) {
    save.player.gold += reward.gold || 0;
    E.grantExp(save, reward.exp || 0);
    var names = [];
    (reward.items || []).forEach(function (templateId) {
      var item = E.addInventoryItem(save, templateId);
      var bonus = E.itemBonus(item);
      names.push(bonus.name);
    });
    lastReward = {
      roomIndex: room.index,
      text: reward.text || "房间清理完成。",
      gold: reward.gold || 0,
      exp: reward.exp || 0,
      items: names,
    };
    renderTop();
  }

  function startBattle(room) {
    battleHandled = false;
    lastAutoSkill = 0;
    activeHeroUid = "hero_" + save.team[0];
    targetEnemyUid = null;
    $("battleRoomName").textContent = room.name;
    $("battleLog").innerHTML = "";
    battle = new E.Battle({
      save: save,
      room: room,
      run: run,
      team: save.team.slice(),
      onLog: appendBattleLog,
      onDamage: showFloatDamage,
      onDeath: function () {},
      onEnd: function (result) {
        handleBattleEnd(result, room);
      },
    });
    targetEnemyUid = battle.enemies[0] ? battle.enemies[0].uid : null;
    renderBattleUnits();
    renderSkillButtons();
    showScreen("battle");
    lastFrame = performance.now();
    stopBattleLoop();
    rafId = requestAnimationFrame(battleLoop);
  }

  function battleLoop(now) {
    if (!battle || !$("screen-battle").classList.contains("active")) {
      rafId = null;
      return;
    }
    var dt = Math.min((now - lastFrame) / 1000, 0.05);
    lastFrame = now;
    battle.tick(dt);
    if (!battle.ended && battle.elapsed - lastAutoSkill > 3.2) {
      autoUseSkills();
      lastAutoSkill = battle.elapsed;
    }
    updateBattleUI();
    if (battle.ended) {
      rafId = null;
      return;
    }
    rafId = requestAnimationFrame(battleLoop);
  }

  function autoUseSkills() {
    battle.aliveUnits("hero").forEach(function (hero) {
      if (hero.uid === activeHeroUid) return;
      var cls = D.classes[hero.classId];
      var skill = cls.skills.slice().sort(function (a, b) {
        return a.cost - b.cost;
      }).find(function (item) {
        return hero.energy >= item.cost && (hero.cooldowns[item.id] || 0) <= 0;
      });
      if (skill) battle.useSkill(hero.uid, skill.id);
    });
  }

  function stopBattleLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
  }

  function renderBattleUnits() {
    var snap = battle.snapshot();
    $("heroUnits").innerHTML = snap.heroes
      .map(function (unit) {
        return (
          '<div class="unit-card" data-uid="' + unit.uid + '">' +
          '<div class="unit-top"><div class="unit-mark" style="color:' + unit.color + '">' + unit.mark + "</div>" +
          '<div class="unit-name"><b>' + unit.name + "</b><small>" + unit.className + "</small></div></div>" +
          '<div class="bar"><i class="hp-bar"></i></div>' +
          '<div class="bar shield"><i class="shield-bar"></i></div>' +
          '<div class="bar energy"><i class="energy-bar"></i></div>' +
          '<div class="unit-meta"><span class="hp-text"></span><span class="energy-text"></span><span class="status-text"></span></div>' +
          "</div>"
        );
      })
      .join("");

    $("enemyUnits").innerHTML = snap.enemies
      .map(function (unit) {
        return (
          '<div class="unit-card" data-uid="' + unit.uid + '">' +
          '<div class="unit-top"><div class="unit-mark" style="color:' + unit.color + '">' + unit.mark + "</div>" +
          '<div class="unit-name"><b>' + unit.name + "</b><small>" + (unit.elite ? "精英" : "普通敌人") + "</small></div></div>" +
          '<div class="bar"><i class="hp-bar"></i></div>' +
          '<div class="bar shield"><i class="shield-bar"></i></div>' +
          '<div class="unit-meta"><span class="hp-text"></span><span class="status-text"></span></div>' +
          "</div>"
        );
      })
      .join("");

    Array.prototype.forEach.call(document.querySelectorAll("#heroUnits .unit-card"), function (node) {
      node.addEventListener("click", function () {
        activeHeroUid = node.getAttribute("data-uid");
        renderSkillButtons();
        updateBattleUI();
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll("#enemyUnits .unit-card"), function (node) {
      node.addEventListener("click", function () {
        targetEnemyUid = node.getAttribute("data-uid");
        battle.targetEnemyId = targetEnemyUid;
        updateBattleUI();
      });
    });

    updateBattleUI();
  }

  function updateBattleUI() {
    if (!battle) return;
    var snap = battle.snapshot();
    $("battleTime").textContent = snap.elapsed.toFixed(1);

    snap.heroes.concat(snap.enemies).forEach(function (unit) {
      var node = document.querySelector('.unit-card[data-uid="' + unit.uid + '"]');
      if (!node) return;
      node.classList.toggle("dead", !unit.alive);
      node.classList.toggle("selected", unit.uid === activeHeroUid);
      node.classList.toggle("targeted", unit.uid === targetEnemyUid);
      var hpBar = node.querySelector(".hp-bar");
      if (hpBar) hpBar.style.width = Math.max(0, (unit.hp / unit.maxHp) * 100) + "%";
      var shieldBar = node.querySelector(".shield-bar");
      if (shieldBar) shieldBar.style.width = Math.min(100, (unit.shield / unit.maxHp) * 100) + "%";
      var energyBar = node.querySelector(".energy-bar");
      if (energyBar) energyBar.style.width = (unit.energy || 0) + "%";
      var hpText = node.querySelector(".hp-text");
      if (hpText) hpText.textContent = unit.hp + "/" + unit.maxHp + (unit.shield ? " 盾" + unit.shield : "");
      var energyText = node.querySelector(".energy-text");
      if (energyText) energyText.textContent = "能量 " + (unit.energy || 0);
      var statusText = node.querySelector(".status-text");
      if (statusText) statusText.textContent = statusLabel(unit.statuses);
    });

    updateSkillButtons(snap);
  }

  function statusLabel(statuses) {
    if (!statuses || !statuses.length) return "";
    var names = {
      burn: "灼烧",
      slow: "减速",
      weaken: "弱化",
      shock: "感电",
      defUp: "防御",
      taunt: "嘲讽",
    };
    return statuses
      .map(function (status) {
        return names[status.type] || status.type;
      })
      .join("/");
  }

  function renderSkillButtons() {
    if (!battle) return;
    var hero = battle.findUnit(activeHeroUid);
    if (!hero || !hero.alive) {
      var alive = battle.aliveUnits("hero")[0];
      if (alive) activeHeroUid = alive.uid;
      hero = alive;
    }
    if (!hero) {
      $("skillButtons").innerHTML = '<div class="small">暂无可行动角色</div>';
      return;
    }
    var cls = D.classes[hero.classId];
    $("activeHeroLabel").textContent = hero.name + " · " + cls.name + " · 能量 " + Math.round(hero.energy);
    $("skillButtons").innerHTML = cls.skills
      .map(function (skill) {
        return (
          '<button class="skill-btn" data-skill="' + skill.id + '">' +
          "<b>" + skill.name + "</b>" +
          "<small>" + skill.cost + " 能量 · " + skill.cd + "s 冷却</small>" +
          '<span class="skill-cd"></span>' +
          "</button>"
        );
      })
      .join("");

    Array.prototype.forEach.call(document.querySelectorAll(".skill-btn"), function (node) {
      node.addEventListener("click", function () {
        var result = battle.useSkill(activeHeroUid, node.getAttribute("data-skill"));
        if (!result.ok) toast(result.message);
        updateBattleUI();
      });
    });
    updateSkillButtons(battle.snapshot());
  }

  function updateSkillButtons(snap) {
    var hero = battle.findUnit(activeHeroUid);
    if (!hero) return;
    Array.prototype.forEach.call(document.querySelectorAll(".skill-btn"), function (node) {
      var skillId = node.getAttribute("data-skill");
      var cls = D.classes[hero.classId];
      var skill = cls.skills.find(function (item) {
        return item.id === skillId;
      });
      var cd = Math.ceil(hero.cooldowns[skillId] || 0);
      var cdNode = node.querySelector(".skill-cd");
      if (cdNode) cdNode.textContent = cd > 0 ? cd + "s" : "";
      node.disabled = !hero.alive || cd > 0 || hero.energy < skill.cost || snap.ended;
    });
  }

  function appendBattleLog(entry) {
    var node = $("battleLog");
    var line = document.createElement("div");
    line.className = "log-line " + entry.kind;
    line.textContent = entry.time.toFixed(1) + "s  " + entry.text;
    node.appendChild(line);
    node.scrollTop = node.scrollHeight;
  }

  function showFloatDamage(data) {
    var layer = $("floatLayer");
    if (!layer) return;
    var target = document.querySelector('.unit-card[data-uid="' + data.targetUid + '"]');
    if (!target) return;
    var side = target.closest(".hero-side") ? 24 : 74;
    var span = document.createElement("span");
    span.className = "float-num " + (data.kind === "magic" ? "magic" : data.kind === "burn" ? "burn" : "");
    span.textContent = "-" + data.amount;
    span.style.left = side + rand(-7, 7) + "%";
    span.style.top = 28 + Math.random() * 52 + "%";
    layer.appendChild(span);
    setTimeout(function () {
      span.remove();
    }, 950);
  }

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  function handleBattleEnd(result, room) {
    if (battleHandled) return;
    battleHandled = true;
    setTimeout(function () {
      var reward;
      if (result === "win") {
        reward = E.rewardForRoom(room, run);
        save.player.gold += reward.gold;
        E.grantExp(save, reward.exp);
        var names = [];
        reward.items.forEach(function (templateId) {
          var item = E.addInventoryItem(save, templateId);
          names.push(E.itemBonus(item).name);
        });
        room.cleared = true;
        run.exploration = Math.min(100, run.exploration + (room.type === "elite" ? 30 : 18));
        run.current += 1;
        lastReward = {
          roomIndex: room.index,
          text: result === "win" ? "敌人已被清除。" : "",
          gold: reward.gold,
          exp: reward.exp,
          items: names,
        };
        persist();
        battle = null;
        if (run.current >= run.rooms.length) completeRun();
        else showScreen("dungeon");
      } else {
        run.status = "failed";
        persist();
        battle = null;
        showResult(false, "队伍全灭", "灰烬地窖的探索提前结束。");
      }
    }, 700);
  }

  function completeRun() {
    run.status = "cleared";
    save.player.wins += 1;
    persist();
    showResult(true, "探索完成", "守门者倒下，灰烬地窖暂时恢复平静。");
  }

  function showResult(success, title, desc) {
    $("resultBadge").textContent = success ? "胜" : "败";
    $("resultBadge").classList.toggle("fail", !success);
    $("resultTitle").textContent = title;
    $("resultDesc").textContent = desc;
    $("resultStats").innerHTML =
      "<div><span>探索度</span><b>" + (run ? run.exploration : 0) + "%</b></div>" +
      "<div><span>金币收益</span><b>" + (run ? run.goldEarned : 0) + "</b></div>" +
      "<div><span>获得装备</span><b>" + (run ? run.itemsEarned : 0) + "</b></div>";
    showScreen("result");
  }

  function bindNavButtons() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-nav]"), function (node) {
      node.addEventListener("click", function () {
        showScreen(node.getAttribute("data-nav"));
      });
    });
  }

  function bindGlobalEvents() {
    $("btnContinue").addEventListener("click", function () {
      save = E.load();
      if (!save) {
        toast("没有可用存档");
        return;
      }
      renderTop();
      showScreen("hall");
    });

    $("btnNew").addEventListener("click", function () {
      var existing = E.load();
      var create = function () {
        save = E.defaultSave("无名冒险者");
        run = null;
        persist();
        renderTop();
        showScreen("hall");
        toast("新的旅程开始了");
      };
      if (existing) openModal("重新开始", "这会覆盖当前存档，确定继续吗？", create);
      else create();
    });

    $("btnStartRun").addEventListener("click", startRun);

    $("btnReset").addEventListener("click", function () {
      openModal("重开存档", "所有角色、装备和进度都会被清除，确定继续吗？", function () {
        E.clear();
        save = null;
        run = null;
        battle = null;
        showScreen("title");
        renderTop();
        toast("存档已清除");
      });
    });

    $("btnResultHall").addEventListener("click", function () {
      run = null;
      showScreen("hall");
    });

    $("btnResultAgain").addEventListener("click", startRun);

    $("modalCancel").addEventListener("click", closeModal);
    document.querySelector("[data-close-modal]").addEventListener("click", closeModal);
    $("modalConfirm").addEventListener("click", function () {
      var action = modalAction;
      closeModal();
      if (action) action();
    });

    bindNavButtons();
  }

  function init() {
    renderTop();
    bindGlobalEvents();
    $("btnContinue").disabled = !save;
    $("btnContinue").textContent = save ? "继续冒险" : "暂无存档";
    showScreen("title");
  }

  init();
})();
