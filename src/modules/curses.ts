import { ChatroomCharacter, getChatroomCharacter, getPlayerCharacter } from "../characters";
import { BaseModule } from "./_BaseModule";
import { arrayUnique, capitalizeFirstLetter, dictionaryProcess, formatTimeInterval, isObject, typedObjectAssumedEntries, typedObjectAssumedKeys } from "../utils";
import { ChatRoomActionMessage, getCharacterName, getVisibleGroupName, isAssetGroupName, itemColorsEquals, SendNotificationWithCheck } from "../utilsClub";
import { AccessLevel, checkPermissionAccess, registerPermission } from "./authority";
import { notifyOfChange, queryHandlers } from "./messaging";
import { modStorageSync, modStorageSyncBatch } from "./storage";
import { LogEntryType, logMessage } from "./log";
import { moduleIsEnabled } from "./presets";
import { ModuleCategory, Preset, ConditionsLimit } from "../constants";
import { callOriginal, hookFunction, removeAllHooksByModule, trackFunction } from "../patching";
import { Command_fixExclamationMark, COMMAND_GENERIC_ERROR, Command_pickAutocomplete, Command_selectGroup, Command_selectGroupAutocomplete, registerWhisperCommand } from "./commands";
import {
	ConditionsIsConditionInEffect,
	ConditionsAutocompleteSubcommand,
	ConditionsConditionBlockedByRule,
	ConditionsCheckAccess,
	ConditionsGetCategoryData,
	ConditionsGetCategoryPublicData,
	ConditionsGetCondition,
	ConditionsRegisterCategory,
	ConditionsRemoveCondition,
	ConditionsRunSubcommand,
	ConditionsSetCondition,
	ConditionsSubcommand,
	ConditionsSubcommands,
	ConditionsUpdate,
	ConditionsCategoryInfluencedByRule,
} from "./conditions";
import { cursedChange, CURSES_TRIGGER_TEXTS, CURSES_TRIGGER_TEXTS_BATCH } from "./cursesConstants";
import { BCX_setInterval, BCX_setTimeout } from "../BCXContext";
import { ValidationVerifyCraftData } from "./wardrobe";
import { BCXGlobalEventSystem } from "../event";

import cloneDeep from "lodash-es/cloneDeep";
import isEqual from "lodash-es/isEqual";
import { omitBy, isNil } from "lodash-es";
import zod, { ZodType } from "zod";

const CURSES_ANTILOOP_RESET_INTERVAL = 60_000;
const CURSES_ANTILOOP_THRESHOLD = 10;
const CURSES_ANTILOOP_SUSPEND_TIME = 600_000;

export const CURSE_IGNORED_PROPERTIES = new Set([
	...ValidationModifiableProperties,

	// Consists of transient and/or highly mutable properties such as the futuristic bra's `HeartRate`
	...CraftingPropertyExclude,
]);

export const CURSE_IGNORED_EFFECTS = ["Lock"];
// Ignore slave collars, as they are forced by BC
const CURSE_IGNORED_ITEMS = ["SlaveCollar", "ClubSlaveCollar"];

/** Screens on which curses don't trigger at all */
const CURSE_INACTIVE_SCREENS: (() => boolean)[] = [
	() => CurrentScreen === "Appearance",
	() => CurrentScreen === "Wardrobe",
	() => CurrentScreen === "ChatSelect",
	() => CurrentScreen === "ChatSearch",
	() => CurrentScreen === "ChatAdmin" && ChatAdminMode === "create",
	() => GameVersion !== "R121" && ItemColorCurrentMode === ItemColorMode.COLOR_PICKER,
];

// Pause curses on certain screens and when talking with NPC altogether
function isCursePaused() {
	return CURSE_INACTIVE_SCREENS.some(v => v()) || CurrentCharacter?.IsNpc();
}

const BCColorSchema = zod.custom<BCColor>((val) => {
	if (typeof val !== "string") return false;

	return (
		["Default", "Black", "White", "Asian"].includes(val) ||
		/^#(?:[0-9a-fA-F]{3}){1,2}$/.test(val)
	);
});

const ItemColorSchema = zod.union([
	BCColorSchema,
	zod.array(BCColorSchema),
]);

export function curseShouldCurseDifficulty(group: AssetGroup | null | undefined): boolean {
	return group?.Category !== "Appearance";
}

export function curseMakeSavedProperty(properties: ItemProperties | undefined, group?: AssetGroup | null): ItemProperties {
	const result: ItemProperties = {};

	if (isObject(properties)) {
		for (const key of Object.keys(properties) as (keyof ItemProperties)[]) {
			if (key === "Effect") {
				if (Array.isArray(properties.Effect) && properties.Effect.every(i => typeof i === "string")) {
					const effect = properties.Effect.filter(i => !CURSE_IGNORED_EFFECTS.includes(i));
					if (effect.length > 0) {
						result.Effect = effect;
					}
				} else {
					console.error(`BCX: Bad effect of properties: `, properties.Effect);
				}
			} else if (key === "Difficulty" && !curseShouldCurseDifficulty(group)) {
				continue;
			} else if (!CURSE_IGNORED_PROPERTIES.has(key) && properties[key] !== undefined) {
				// @ts-expect-error: Copying member between same type objects
				result[key] = cloneDeep(properties[key]);
			}
		}
	}

	return result;
}

function curseCreateCurseItemInfo(item: Item): CursedItemInfo {
	const result: CursedItemInfo = {
		Name: item.Asset.Name,
		curseProperty: false,
		Difficulty: item.Difficulty || undefined,
		Color: !ItemColorIsDefault(item) ? cloneDeep(item.Color) : undefined,
		Property: curseMakeSavedProperty(item.Property, item.Asset.Group),
		Craft: ValidationVerifyCraftData(item.Craft, item.Asset).result,
	};

	if (Object.keys(result.Property!).length === 0) {
		delete result.Property;
	}

	return result;
}

export function curseAllowItemCurseProperty(asset: Asset): boolean {
	return !!(
		asset.Extended ||
		asset.Effect?.includes("Egged") ||
		asset.AllowEffect?.includes("Egged") ||
		asset.Effect?.includes("UseRemote") ||
		asset.AllowEffect?.includes("UseRemote")
	);
}

export function curseDefaultItemCurseProperty(asset: Asset): boolean {
	return curseAllowItemCurseProperty(asset) &&
		// Only extended items make sense to curse properties of
		asset.Extended &&
		// Only typed and modular items are allowed as they don't have extra logic by themselves
		["typed", "modular"].includes(asset.Archetype ?? "") &&
		// Do not curse items that can change by themselves
		!asset.DynamicScriptDraw;
}

export function curseItem(Group: AssetGroupName, curseProperty: boolean | null, character: ChatroomCharacter | null, showMessage: boolean = true): boolean {
	// Cursing changes both the curse and the log; save only once (it was saved 3 times per curse)
	return modStorageSyncBatch(() => curseItemUnbatched(Group, curseProperty, character, showMessage));
}

function curseItemUnbatched(Group: AssetGroupName, curseProperty: boolean | null, character: ChatroomCharacter | null, showMessage: boolean): boolean {
	if (!moduleIsEnabled(ModuleCategory.Curses))
		return false;

	const group = AssetGroup.find(g => g.Name === Group);

	if (!group || (typeof curseProperty !== "boolean" && curseProperty !== null)) {
		console.error(`BCX: Attempt to curse with invalid data`, Group, curseProperty);
		return false;
	}

	if (group.Category === "Appearance" && !group.AllowCustomize) {
		console.warn(`BCX: Attempt to curse non-customizable slot`, Group);
		return false;
	}

	if (character && !ConditionsCheckAccess("curses", Group, character)) {
		return false;
	}

	const currentItem = InventoryGet(Player, Group);

	if (!currentItem && !group.AllowNone) {
		console.error(`BCX: Refusing to curse empty group that doesn't allow none`);
		return false;
	}

	if (currentItem) {

		if (curseProperty === null) {
			if (ConditionsGetCondition("curses", Group))
				return true;
			curseProperty = curseDefaultItemCurseProperty(currentItem.Asset);
		}

		if (!curseAllowItemCurseProperty(currentItem.Asset) && curseProperty) {
			console.warn(`BCX: Attempt to curse properties of item ${currentItem.Asset.Group.Name}:${currentItem.Asset.Name}, while not allowed`);
			curseProperty = false;
		}

		const newCurse = curseCreateCurseItemInfo(currentItem);
		if (curseProperty) {
			newCurse.curseProperty = true;
		}
		if (ConditionsGetCategoryData("curses").data?.itemRemove && group.AllowNone) {
			newCurse.itemRemove = true;
		}
		ConditionsSetCondition("curses", Group, newCurse, character);
		if (character) {
			logMessage("curse_change", LogEntryType.plaintext, `${character} cursed ${Player.Name}'s ${group.AllowNone ? currentItem.Asset.Description : group.Description}`);
			if (showMessage && !character.isPlayer()) {
				SendNotificationWithCheck({ msg: `${character.toNicknamedString()} cursed the ${group.AllowNone ? currentItem.Asset.Description : group.Description} on you`, category: ModuleCategory.Curses });
			}
		}
	} else {
		ConditionsSetCondition("curses", Group, null, character);
		if (character) {
			logMessage("curse_change", LogEntryType.plaintext, `${character} cursed ${Player.Name}'s body part to stay exposed (${getVisibleGroupName(group)})`);
			if (showMessage && !character.isPlayer()) {
				SendNotificationWithCheck({ msg: `${character.toNicknamedString()} put a curse on you, forcing part of your body to stay exposed (${getVisibleGroupName(group)})`, category: ModuleCategory.Curses });
			}
		}
	}

	modStorageSync();
	notifyOfChange();
	return true;
}

export function curseBatch(mode: "items" | "clothes" | "body", includingEmpty: boolean, character: ChatroomCharacter | null): boolean {
	if (character && !checkPermissionAccess("curses_normal", character) && !checkPermissionAccess("curses_limited", character))
		return false;

	let assetGroups: AssetGroup[];
	if (mode === "items") {
		assetGroups = AssetGroup.filter(i => i.Category === "Item" && (includingEmpty || InventoryGet(Player, i.Name)));
	} else if (mode === "clothes") {
		assetGroups = AssetGroup.filter(i => i.Category === "Appearance" && i.Clothing && (includingEmpty || InventoryGet(Player, i.Name)));
	} else if (mode === "body") {
		assetGroups = AssetGroup.filter(i => i.Category === "Appearance" && !i.Clothing && i.AllowCustomize && (includingEmpty || InventoryGet(Player, i.Name)));
	} else {
		console.error(`BCX: Attempt to curse in invalid mode`, mode);
		return false;
	}

	if (character) {
		logMessage("curse_change", LogEntryType.plaintext, `${character} cursed all of ${Player.Name}'s ` +
			`${includingEmpty ? "" : "occupied "}${mode === "items" ? "item" : mode === "clothes" ? "clothing" : "body"} slots`);
		if (!character.isPlayer()) {
			SendNotificationWithCheck({ msg: `${character.toNicknamedString()} cursed all of your ${includingEmpty ? "" : "occupied "}${mode === "items" ? "item" : mode === "clothes" ? "clothing" : "body"} slots`, category: ModuleCategory.Curses });
		}
	}

	return modStorageSyncBatch(() => {
		for (const group of assetGroups) {
			if (ConditionsGetCondition("curses", group.Name))
				continue;
			if (character && !ConditionsCheckAccess("curses", group.Name, character))
				continue;
			if (!curseItem(group.Name, null, character, false))
				return false;
		}
		return true;
	});
}

export function curseLift(Group: AssetGroupName, character: ChatroomCharacter | null): boolean {
	if (!moduleIsEnabled(ModuleCategory.Curses))
		return false;

	if (character && !ConditionsCheckAccess("curses", Group, character))
		return false;

	const curse = ConditionsGetCondition("curses", Group);
	if (curse) {
		if (ConditionsConditionBlockedByRule("curses", curse, character))
			return false;

		const group = AssetGroup.find(g => g.Name === Group);
		if (character && group) {
			const itemName = curse.data && AssetGet(Player.AssetFamily, Group, curse.data.Name)?.Description;
			if (itemName) {
				logMessage("curse_change", LogEntryType.plaintext, `${character} lifted the curse on ${Player.Name}'s ${itemName}`);
				if (!character.isPlayer()) {
					SendNotificationWithCheck({ msg: `${character.toNicknamedString()} lifted the curse on your ${itemName}`, category: ModuleCategory.Curses });
				}
			} else {
				logMessage("curse_change", LogEntryType.plaintext, `${character} lifted the curse on ${Player.Name}'s body part (${getVisibleGroupName(group)})`);
				if (!character.isPlayer()) {
					SendNotificationWithCheck({ msg: `${character.toNicknamedString()} lifted the curse on part of your body (${getVisibleGroupName(group)})`, category: ModuleCategory.Curses });
				}
			}
		}
		ConditionsRemoveCondition("curses", Group);
		return true;
	}
	return false;
}

export function curseLiftAll(character: ChatroomCharacter | null): boolean {
	if (!moduleIsEnabled(ModuleCategory.Curses))
		return false;

	if (character) {
		if (!checkPermissionAccess("curses_normal", character) || !checkPermissionAccess("curses_limited", character)) return false;

		// As we don't check individual curses, we block liftAll globally when influencing rules are active
		if (ConditionsCategoryInfluencedByRule("curses", character)) return false;

		logMessage("curse_change", LogEntryType.plaintext, `${character} lifted all curse on ${Player.Name}`);
		if (!character.isPlayer()) {
			SendNotificationWithCheck({ msg: `${character.toNicknamedString()} lifted all curses on you`, category: ModuleCategory.Curses });
		}
	}
	ConditionsRemoveCondition("curses", typedObjectAssumedKeys(ConditionsGetCategoryData("curses").conditions));
	return true;
}

export class ModuleCurses extends BaseModule {
	private resetTimer: number | null = null;
	private triggerCounts: Map<string, number> = new Map();
	private suspendedUntil: Map<string, number> = new Map();

	private pendingMessages: Record<cursedChange | "autoremove", string[]> = {
		remove: [],
		add: [],
		swap: [],
		update: [],
		color: [],
		autoremove: [],
	};

	private pendingAppearanceUpdate: boolean = false;
	private appearanceUpdateTimer: number | null = null;

	init() {
		registerPermission("curses_normal", {
			name: "Allows handling curses on non-limited object slots",
			category: ModuleCategory.Curses,
			defaults: {
				[Preset.dominant]: [true, AccessLevel.lover],
				[Preset.switch]: [true, AccessLevel.lover],
				[Preset.submissive]: [false, AccessLevel.mistress],
				[Preset.slave]: [false, AccessLevel.mistress],
			},
		});
		registerPermission("curses_limited", {
			name: "Allows handling curses on limited object slots",
			category: ModuleCategory.Curses,
			defaults: {
				[Preset.dominant]: [true, AccessLevel.owner],
				[Preset.switch]: [true, AccessLevel.owner],
				[Preset.submissive]: [false, AccessLevel.lover],
				[Preset.slave]: [false, AccessLevel.lover],
			},
		});
		registerPermission("curses_global_configuration", {
			name: "Allows editing the global curses configuration",
			category: ModuleCategory.Curses,
			defaults: {
				[Preset.dominant]: [true, AccessLevel.owner],
				[Preset.switch]: [true, AccessLevel.owner],
				[Preset.submissive]: [false, AccessLevel.lover],
				[Preset.slave]: [false, AccessLevel.lover],
			},
		});
		registerPermission("curses_change_limits", {
			name: "Allows to limit/block individual curse object slots",
			category: ModuleCategory.Curses,
			defaults: {
				[Preset.dominant]: [true, AccessLevel.self],
				[Preset.switch]: [true, AccessLevel.self],
				[Preset.submissive]: [true, AccessLevel.self],
				[Preset.slave]: [false, AccessLevel.owner],
			},
		});
		registerPermission("curses_color", {
			name: "Allow changing colors of cursed objects",
			category: ModuleCategory.Curses,
			defaults: {
				[Preset.dominant]: [true, AccessLevel.lover],
				[Preset.switch]: [true, AccessLevel.lover],
				[Preset.submissive]: [true, AccessLevel.mistress],
				[Preset.slave]: [false, AccessLevel.mistress],
			},
		});
		registerPermission("curses_view_originator", {
			name: "Allow to view who added the curse originally",
			category: ModuleCategory.Curses,
			defaults: {
				[Preset.dominant]: [true, AccessLevel.self],
				[Preset.switch]: [true, AccessLevel.self],
				[Preset.submissive]: [true, AccessLevel.mistress],
				[Preset.slave]: [true, AccessLevel.mistress],
			},
		});

		queryHandlers.curseItem = (sender, data) => {
			if (
				isObject(data) &&
				typeof data.Group === "string" &&
				isAssetGroupName(data.Group) &&
				(typeof data.curseProperties === "boolean" || data.curseProperties === null)
			) {
				return curseItem(data.Group, data.curseProperties, sender);
			} else {
				return undefined;
			}
		};
		queryHandlers.curseLift = (sender, data) => {
			if (typeof data === "string" && isAssetGroupName(data)) {
				return curseLift(data, sender);
			} else {
				return undefined;
			}
		};
		queryHandlers.curseBatch = (sender, data) => {
			if (isObject(data) && typeof data.mode === "string" && typeof data.includingEmpty === "boolean") {
				return curseBatch(data.mode, data.includingEmpty, sender);
			} else {
				return undefined;
			}
		};
		queryHandlers.curseLiftAll = (sender) => {
			return curseLiftAll(sender);
		};

		registerWhisperCommand("modules", "curses", "- Manage curses", (argv, sender, respond) => {
			if (!moduleIsEnabled(ModuleCategory.Curses)) {
				return respond(`Curses module is disabled.`);
			}
			const subcommand = (argv[0] || "").toLocaleLowerCase();
			const cursesInfo = ConditionsGetCategoryPublicData("curses", sender).conditions;
			if (ConditionsSubcommands.includes(subcommand as ConditionsSubcommand)) {
				return ConditionsRunSubcommand("curses", argv, sender, respond);
			} else if (subcommand === "list") {
				let result = "Current curses:";
				for (const [k, v] of typedObjectAssumedEntries(cursesInfo)) {
					if (!v)
						continue;
					const group = AssetGroup.find(g => g.Name === k);
					if (!group) {
						console.warn(`BCX: Unknown group ${k}`);
						continue;
					}

					let resultItem = `\n[${group.Category === "Item" ? "Item" : group.Clothing ? "Clothing" : "Body"}] `;

					if (v.data === null) {
						resultItem += `Blocked: ${getVisibleGroupName(group)}`;
					} else {
						const item = AssetGet(Player.AssetFamily, k, v.data.Name);
						const timerText = `Timer: ${v.timer ? formatTimeInterval(v.timer - Date.now(), "short") : "∞"}`;
						resultItem += `${item?.Description ?? v.data.Name} (${getVisibleGroupName(group)}) | ${timerText}` +
							`${v.data.curseProperties ? " | Item configuration also cursed" : ""}`;
					}
					if (result.length + resultItem.length >= 990) {
						result += "\n...";
						respond(result);
						result = "Current curses (continued):";
					}
					result += resultItem;
				}
				respond(result);
			} else if (subcommand === "listgroups") {
				const listgroup = (argv[1] || "").toLocaleLowerCase();
				if (listgroup === "items") {
					let result = `List of item groups:`;
					const AssetGroupItems = AssetGroup.filter(g => g.Category === "Item");
					for (const group of AssetGroupItems) {
						const currentItem = InventoryGet(Player, group.Name);
						const itemIsCursed = cursesInfo[group.Name] !== undefined;

						result += `\n${getVisibleGroupName(group)}: ${currentItem ? currentItem.Asset.Description : "[Nothing]"}`;
						if (itemIsCursed) {
							result += ` [cursed]`;
						}
					}
					respond(result);
				} else if (listgroup === "clothes") {
					let result = `List of clothes groups:`;
					const AssetGroupClothings = AssetGroup.filter(g => g.Category === "Appearance" && g.Clothing);
					for (const group of AssetGroupClothings) {
						const currentItem = InventoryGet(Player, group.Name);
						const clothingIsCursed = cursesInfo[group.Name] !== undefined;

						result += `\n${getVisibleGroupName(group)}: ${currentItem ? currentItem.Asset.Description : "[Nothing]"}`;
						if (clothingIsCursed) {
							result += ` [cursed]`;
						}
					}
					respond(result);
				} else if (listgroup === "body") {
					let result = `List of body groups:`;
					const AssetGroupBody = AssetGroup.filter(g => g.Category === "Appearance" && !g.Clothing && g.AllowCustomize);
					for (const group of AssetGroupBody) {
						const currentItem = InventoryGet(Player, group.Name);
						const bodyIsCursed = cursesInfo[group.Name] !== undefined;

						result += `\n${getVisibleGroupName(group)}: ${currentItem ? currentItem.Asset.Description : "[Nothing]"}`;
						if (bodyIsCursed) {
							result += ` [cursed]`;
						}
					}
					respond(result);
				} else {
					respond(Command_fixExclamationMark(sender, `Expected one of:\n` +
						`!curses listgroups items\n` +
						`!curses listgroups clothes\n` +
						`!curses listgroups body`
					));
				}
			} else if (subcommand === "curse") {
				const group = Command_selectGroup(argv[1] || "", getPlayerCharacter());
				if (typeof group === "string") {
					return respond(group);
				}
				if (cursesInfo[group.Name] !== undefined) {
					return respond(`This group or item is already cursed`);
				}
				respond(curseItem(group.Name, null, sender) ? `Ok.` : COMMAND_GENERIC_ERROR);
			} else if (subcommand === "curseworn" || subcommand === "curseall") {
				const group = (argv[1] || "").toLocaleLowerCase();
				if (group === "items" || group === "clothes" || group === "body") {
					return respond(curseBatch(group, subcommand === "curseall", sender) ? `Ok.` : COMMAND_GENERIC_ERROR);
				}
				respond(Command_fixExclamationMark(sender, `Expected one of:\n` +
					`!curses ${subcommand} items\n` +
					`!curses ${subcommand} clothes\n` +
					`!curses ${subcommand} body`
				));
			} else if (subcommand === "lift") {
				const group = Command_selectGroup(argv[1] || "", getPlayerCharacter());
				if (typeof group === "string") {
					return respond(group);
				}
				if (cursesInfo[group.Name] === undefined) {
					return respond(`This group or item is not cursed`);
				}
				respond(curseLift(group.Name, sender) ? `Ok.` : COMMAND_GENERIC_ERROR);
			} else if (subcommand === "liftall") {
				respond(curseLiftAll(sender) ? `Ok.` : COMMAND_GENERIC_ERROR);
			} else if (subcommand === "configuration") {
				const group = Command_selectGroup(argv[1] || "", getPlayerCharacter());
				if (typeof group === "string") {
					return respond(group);
				}
				const curse = cursesInfo[group.Name];
				if (!curse) {
					return respond(`This group or item is not cursed`);
				}
				const target = (argv[2] || "").toLocaleLowerCase();
				if (target !== "yes" && target !== "no") {
					return respond(`Expected yes or no`);
				}
				if (curse.data == null) {
					return respond(`Empty groups cannot have configuration cursed`);
				}
				const asset = AssetGet(Player.AssetFamily, group.Name, curse.data.Name);
				if (asset && target === "yes" && !curseAllowItemCurseProperty(asset)) {
					return respond(`This item cannot have configuration cursed`);
				}
				curse.data.curseProperties = target === "yes";
				respond(ConditionsUpdate("curses", group.Name, curse, sender) ? `Ok.` : COMMAND_GENERIC_ERROR);
			} else if (subcommand === "autoremove") {
				const group = Command_selectGroup(argv[1] || "", getPlayerCharacter());
				if (typeof group === "string") {
					return respond(group);
				}
				const curse = cursesInfo[group.Name];
				if (!curse) {
					return respond(`This group or item is not cursed`);
				}
				if (!curse.requirements) {
					return respond(`Cannot change autoremove while the curse uses the global configuration. First use:\ncurses triggers <curse> global no`);
				}
				const target = (argv[2] || "").toLocaleLowerCase();
				if (target !== "yes" && target !== "no") {
					return respond(`Expected yes or no`);
				}
				if (curse.data == null) {
					return respond(`Empty groups have no item to be automatically removed`);
				}
				curse.data.itemRemove = target === "yes";
				respond(ConditionsUpdate("curses", group.Name, curse, sender) ? `Ok.` : COMMAND_GENERIC_ERROR);
			} else {
				respond(Command_fixExclamationMark(sender, `!curses usage (page 1):\n` +
					`!curses list - List all cursed <group>s and related info (eg. cursed items)\n` +
					`!curses listgroups <items|clothes|body> - Lists all possible item or cloth <group> slots and worn items\n` +
					`!curses curse <group> - Places a curse on the specified item/cloth <group>\n` +
					`!curses curseworn <items|clothes|body> - Place a curse on all currently worn items/clothes\n` +
					`!curses curseall <items|clothes|body> - Place a curse on all item/cloth slots, both used and empty\n` +
					`!curses lift <group> - Lifts (removes) the curse from the specified item/cloth <group>\n` +
					`!curses liftall - Lifts (removes) all curses\n` +
					`!curses configuration <group> <yes|no> - Curses or uncurses the item configuration of an item/cloth in <group>\n` +
					`!curses autoremove <group> <yes|no> - Removes an item/cloth in <group> when the curse is no longer in effect`
				));
				respond(Command_fixExclamationMark(sender, `!curses usage (page 2):\n` +
					`!curses setactive <group> <yes/no> - Switch the curse and its conditions on and off\n` +
					`!curses triggers <group> global <yes/no> - Set the trigger condition of this curse to the global configuration\n` +
					`!curses triggers <group> help - Set the trigger configuration of a curse\n` +
					`!curses globaltriggers help - Set global trigger configuration\n` +
					`!curses timer <group> help - Set timer options of a curse\n` +
					`!curses defaulttimer help - Set default timer options used on new curses\n` +
					`!curses setlimit <group> <normal/limited/blocked> - Set a limit on certain <group>\n` +
					`\nHint: If an argument contains spaces: "put it in quotes"`
				));
			}
		}, (argv, sender) => {
			if (!moduleIsEnabled(ModuleCategory.Curses)) {
				return [];
			}
			if (argv.length <= 1) {
				return Command_pickAutocomplete(argv[0], ["list", "listgroups", "curse", "curseworn", "curseall", "lift", "liftall", "configuration", "autoremove", ...ConditionsSubcommands]);
			}

			const subcommand = argv[0].toLocaleLowerCase();
			const cursesInfo = ConditionsGetCategoryPublicData("curses", sender).conditions;

			if (ConditionsSubcommands.includes(subcommand as ConditionsSubcommand)) {
				return ConditionsAutocompleteSubcommand("curses", argv, sender);
			} else if (subcommand === "listgroups") {
				if (argv.length === 2) {
					return Command_pickAutocomplete(argv[1], ["items", "clothes"]);
				}
			} else if (subcommand === "curse") {
				if (argv.length === 2) {
					return Command_selectGroupAutocomplete(argv[1] || "", getPlayerCharacter());
				}
			} else if (subcommand === "curseworn" || subcommand === "curseall") {
				if (argv.length === 2) {
					return Command_pickAutocomplete(argv[1], ["items", "clothes"]);
				}
			} else if (subcommand === "lift") {
				if (argv.length === 2) {
					return Command_selectGroupAutocomplete(argv[1] || "", getPlayerCharacter(), G => cursesInfo[G.Name] !== undefined);
				}
			} else if (subcommand === "configuration") {
				if (argv.length === 2) {
					return Command_selectGroupAutocomplete(argv[1] || "", getPlayerCharacter(), G => cursesInfo[G.Name] !== undefined);
				} else if (argv.length === 3) {
					return Command_pickAutocomplete(argv[2], ["yes", "no"]);
				}
			} else if (subcommand === "autoremove") {
				if (argv.length === 2) {
					return Command_selectGroupAutocomplete(argv[1] || "", getPlayerCharacter(), G => cursesInfo[G.Name] !== undefined);
				} else if (argv.length === 3) {
					return Command_pickAutocomplete(argv[2], ["yes", "no"]);
				}
			}

			return [];
		});

		ConditionsRegisterCategory("curses", {
			category: ModuleCategory.Curses,
			permission_normal: "curses_normal",
			permission_limited: "curses_limited",
			permission_configure: "curses_global_configuration",
			permission_changeLimits: "curses_change_limits",
			permission_viewOriginator: "curses_view_originator",
			loadValidateConditionKey: (group): group is AssetGroupName => AssetGroup.some(g => g.Name === group && g.AllowCustomize),
			loadValidateCondition: (group, data) => {
				const info = data.data;
				const assetGroup = AssetGroupGet(Player.AssetFamily, group);

				if (!assetGroup || !assetGroup.AllowCustomize)
					return false;

				if (info === null) {
					if (!assetGroup.AllowNone) {
						console.warn(`BCX: Invalid empty cursed slot without none allowed for '${group}', removing it`, info);
						return false;
					}
					return true;
				}

				if (!isObject(info) ||
					typeof info.Name !== "string" ||
					typeof info.curseProperty !== "boolean"
				) {
					console.error(`BCX: Bad data for cursed item in group ${group}, removing it`, info);
					return false;
				}

				if (info.itemRemove && !assetGroup.AllowNone) {
					console.warn(`BCX: Invalid itemRemove for curse ${group}:${info.Name}, removing it`, info);
					return false;
				}

				if (AssetGet("Female3DCG", group, info.Name) == null) {
					console.warn(`BCX: Unknown cursed item ${group}:${info.Name}, removing it`, info);
					return false;
				}

				if (isObject(info.Property) && "Difficulty" in info.Property && !curseShouldCurseDifficulty(assetGroup)) {
					delete info.Property.Difficulty;
					if (Object.keys(info.Property).length === 0) {
						delete info.Property;
					}
					console.info(`BCX: Removed cursed Difficulty from clothing/body curse ${group}:${info.Name}`);
				}
				return true;
			},
			loadCategorySpecificGlobalData: (data) => {
				if (!isObject(data)) {
					console.warn("BCX: Bad curses global data, resetting");
					data = {
						itemRemove: false,
					};
				}
				if (typeof data.itemRemove !== "boolean") {
					data.itemRemove = false;
				}
				return data;
			},
			stateChangeHandler: this.curseStateChange.bind(this),
			tickHandler: this.curseTick.bind(this),
			afterTickHandler: this.afterCurseTick.bind(this),
			makePublicData: (group, data) => {
				if (data.data === null) {
					return null;
				}
				return {
					Name: data.data.Name,
					curseProperties: data.data.curseProperty,
					itemRemove: data.data.itemRemove ?? false,
				};
			},
			validateCategorySpecificGlobalData: data => isObject(data) && typeof data.itemRemove === "boolean",
			validatePublicData: (group, data) =>
				data === null ||
				isObject(data) &&
				typeof data.Name === "string" &&
				typeof data.curseProperties === "boolean" &&
				typeof data.itemRemove === "boolean" &&
				(!data.itemRemove || !!AssetGroupGet(Player.AssetFamily, group)?.AllowNone),
			updateCondition: (condition, data, updateData, character, rawData) => {
				const group = AssetGroupGet(Player.AssetFamily, condition);
				if (!group)
					return false;
				// Update cannot change cursed item
				if (data.data?.Name !== updateData?.Name)
					return false;
				// Nothing to update on empty slot
				if (!data.data || !updateData)
					return true;

				const asset = AssetGet(Player.AssetFamily, condition, data.data.Name);
				if (!asset) {
					console.warn(`BCX: Curse asset ${condition}:${data.data.Name} not found during update`);
					return false;
				}

				data.data.curseProperty = updateData.curseProperties;
				if (!curseAllowItemCurseProperty(asset) && data.data.curseProperty) {
					console.warn(`BCX: Attempt to curse properties of item ${condition}:${data.data.Name}, while not allowed`);
					data.data.curseProperty = false;
				}

				if (updateData.itemRemove && rawData.requirements && group.AllowNone) {
					data.data.itemRemove = true;
				} else {
					delete data.data.itemRemove;
				}

				return true;
			},
			parseConditionName: (selector, onlyExisting) => {
				const group = Command_selectGroup(selector, getPlayerCharacter(), G => !onlyExisting || onlyExisting.includes(G.Name));
				if (typeof group === "string") {
					return [false, group];
				}
				return [true, group.Name];
			},
			autocompleteConditionName: (selector, onlyExisting) => {
				return Command_selectGroupAutocomplete(selector, getPlayerCharacter(), G => !onlyExisting || onlyExisting.includes(G.Name));
			},
			logLimitChange: (group, character, newLimit) => {
				logMessage("curse_change", LogEntryType.plaintext,
					`${character} changed ${Player.Name}'s curse slot '${group}' permission to ${ConditionsLimit[newLimit]}`);
				if (!character.isPlayer()) {
					SendNotificationWithCheck({ msg: `${character.toNicknamedString()} changed curse slot '${group}' permission to ${ConditionsLimit[newLimit]}`, category: ModuleCategory.Curses, sender: character.MemberNumber });
				}
			},
			logConditionUpdate: (group, character, newData, oldData) => {
				const assetGroup = AssetGroup.find(g => g.Name === group);
				const visibleName = assetGroup ? getVisibleGroupName(assetGroup) : "[ERROR]";

				const didActiveChange = newData.active !== oldData.active;
				const didTimerChange = newData.timer !== oldData.timer || newData.timerRemove !== oldData.timerRemove;
				const didTriggerChange = !isEqual(newData.requirements, oldData.requirements);
				const didItemRemoveChange = newData.requirements != null && newData.data?.itemRemove !== oldData.data?.itemRemove;
				const didItemConfigCurseChange = newData.data?.curseProperties !== oldData.data?.curseProperties;
				const changeEvents = [];
				if (didActiveChange)
					changeEvents.push("active state");
				if (didTimerChange)
					changeEvents.push("timer");
				if (didTriggerChange)
					changeEvents.push("trigger condition");
				if (didItemRemoveChange)
					changeEvents.push("autoremove option");
				if (didItemConfigCurseChange)
					changeEvents.push("item config curse");
				if (changeEvents.length > 0) {
					logMessage("curse_change", LogEntryType.plaintext,
						`${character} changed the ${changeEvents.join(", ")} of ${Player.Name}'s curse on slot '${visibleName}'`);
				}
				if (!character.isPlayer()) {
					if (didActiveChange) {
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} ${newData.active ? "reactivated" : "deactivated"} the curse on slot '${visibleName}'`, category: ModuleCategory.Curses, sender: character.MemberNumber });
					}
					if (newData.timer !== oldData.timer)
						if (newData.timer === null) {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} disabled the timer of the curse on slot '${visibleName}'`, category: ModuleCategory.Curses, sender: character.MemberNumber });
						} else {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} changed the remaining time of the timer of the curse on slot '${visibleName}' to ${formatTimeInterval(newData.timer - Date.now())}`, category: ModuleCategory.Curses, sender: character.MemberNumber });
						}
					if (newData.timer !== null && newData.timerRemove !== oldData.timerRemove)
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} changed the timer behavior of the curse on slot '${visibleName}' to ${newData.timerRemove ? "remove" : "disable"} the curse when time runs out`, category: ModuleCategory.Curses, sender: character.MemberNumber });
					if (didItemRemoveChange) {
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} set the curse on slot '${visibleName}' to ${newData.data?.itemRemove ? "remove" : "keep"} the item when the curse is no longer in effect`, category: ModuleCategory.Curses, sender: character.MemberNumber });
					}
					if (didTriggerChange)
						if (newData.requirements === null) {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} set the curse on slot '${visibleName}' to use the global curses configuration`, category: ModuleCategory.Curses, sender: character.MemberNumber });
						} else {
							const triggers: string[] = [];
							const r = newData.requirements;
							if (r.room) {
								triggers.push(`When ${r.room.inverted ? "not in" : "in"} ${r.room.type} room`);
							}
							if (r.roomName) {
								triggers.push(`When ${r.roomName.inverted ? "not in" : "in"} room named '${r.roomName.name}'`);
							}
							if (r.role) {
								const role = capitalizeFirstLetter(AccessLevel[r.role.role]) + (r.role.role !== AccessLevel.clubowner ? " ↑" : "");
								triggers.push(`When ${r.role.inverted ? "not in" : "in"} room with role '${role}'`);
							}
							if (r.player) {
								const name = getCharacterName(r.player.memberNumber, null);
								triggers.push(`When ${r.player.inverted ? "not in" : "in"} room with member '${r.player.memberNumber}'${name ? ` (${name})` : ""}`);
							}
							if (triggers.length > 0) {
								SendNotificationWithCheck({ msg: `${character.toNicknamedString()} set the curse on slot ${visibleName} to trigger under following conditions:\n` + triggers.join("\n"), category: ModuleCategory.Curses, sender: character.MemberNumber });
							} else {
								SendNotificationWithCheck({ msg: `${character.toNicknamedString()} deactivated all trigger conditions of the curse on slot ${visibleName}. The curse will now always trigger, while it is active`, category: ModuleCategory.Curses, sender: character.MemberNumber });
							}
						}
					if (didItemConfigCurseChange)
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} ${newData.data?.curseProperties ? "cursed" : "lifted the curse of"} the '${visibleName}' item's configuration`, category: ModuleCategory.Curses, sender: character.MemberNumber });
				}
			},
			logCategoryUpdate: (character, newData, oldData) => {
				const didTimerChange = newData.timer !== oldData.timer || newData.timerRemove !== oldData.timerRemove;
				const didTriggerChange = !isEqual(newData.requirements, oldData.requirements);
				const didItemRemoveChange = newData.data?.itemRemove !== oldData.data?.itemRemove;
				const changeEvents = [];
				if (didTimerChange)
					changeEvents.push("default timer");
				if (didTriggerChange)
					changeEvents.push("trigger condition");
				if (didItemRemoveChange)
					changeEvents.push("autoremove option");
				if (changeEvents.length > 0) {
					logMessage("curse_change", LogEntryType.plaintext,
						`${character} changed the ${changeEvents.join(", ")} of ${Player.Name}'s global curses config`);
				}
				if (!character.isPlayer()) {
					if (newData.timer !== oldData.timer)
						if (newData.timer === null) {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} removed the default timer of the global curses configuration`, category: ModuleCategory.Curses, sender: character.MemberNumber });
						} else {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} changed the default timer of the global curses configuration to ${formatTimeInterval(newData.timer)}`, category: ModuleCategory.Curses, sender: character.MemberNumber });
						}
					if (newData.timer !== null && newData.timerRemove !== oldData.timerRemove)
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} changed the default timeout behavior of the global curses configuration to ${newData.timerRemove ? "removal of curses" : "disabling curses"} when time runs out`, category: ModuleCategory.Curses, sender: character.MemberNumber });
					if (didItemRemoveChange) {
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} changed the default curses behaviour to ${newData.data?.itemRemove ? "remove" : "keep"} an item when the curse on it is no longer in effect`, category: ModuleCategory.Curses, sender: character.MemberNumber });
					}
					if (didTriggerChange) {
						const triggers: string[] = [];
						const r = newData.requirements;
						if (r.room) {
							triggers.push(`When ${r.room.inverted ? "not in" : "in"} ${r.room.type} room`);
						}
						if (r.roomName) {
							triggers.push(`When ${r.roomName.inverted ? "not in" : "in"} room named '${r.roomName.name}'`);
						}
						if (r.role) {
							const role = capitalizeFirstLetter(AccessLevel[r.role.role]) + (r.role.role !== AccessLevel.clubowner ? " ↑" : "");
							triggers.push(`When ${r.role.inverted ? "not in" : "in"} room with role '${role}'`);
						}
						if (r.player) {
							const name = getCharacterName(r.player.memberNumber, null);
							triggers.push(`When ${r.player.inverted ? "not in" : "in"} room with member '${r.player.memberNumber}'${name ? ` (${name})` : ""}`);
						}
						if (triggers.length > 0) {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} set the global curses configuration to trigger curses under following conditions:\n` + triggers.join("\n"), category: ModuleCategory.Curses, sender: character.MemberNumber });
						} else {
							SendNotificationWithCheck({ msg: `${character.toNicknamedString()} deactivated all trigger conditions for the global curses configuration. Curses set to this default configuration will now always trigger, while active`, category: ModuleCategory.Curses, sender: character.MemberNumber });
						}
					}
				}
			},
			getDefaultLimits: () => {
				const result: Record<string, ConditionsLimit> = {};
				for (const group of AssetGroup) {
					if (group.Category === "Appearance" && !group.Clothing && group.AllowCustomize) {
						result[group.Name] = ConditionsLimit.limited;
					}
				}
				return result;
			},
			commandConditionSelectorHelp: "group",
			currentExportImport: {
				export(condition, data) {
					return data;
				},
				import(condition, data, character) {
					const validator: ZodType<CursedItemInfo | null> = zod.object({
						Name: zod.string(),
						curseProperty: zod.boolean(),
						Color: ItemColorSchema.optional(),
						Difficulty: zod.number().optional(),
						Property: zod.custom<ItemProperties>(isObject).optional(),
						Craft: zod.any().optional(),
						itemRemove: zod.literal(true).optional(),
					}).nullable();
					const validationResult = validator.safeParse(data);
					if (!validationResult.success) {
						return [false, JSON.stringify(zod.prettifyError(validationResult.error), undefined, "\t")];
					}
					const validatedData = validationResult.data;
					if (validatedData != null && AssetGet("Female3DCG", condition, validatedData.Name) == null) {
						return [false, `Unknown item "${condition}:${validatedData.Name}"`];
					}
					if (validatedData?.Craft != null) {
						const craftValidationResult = ValidationVerifyCraftData(validatedData.Craft, AssetGet("Female3DCG", condition, validatedData.Name));
						if (craftValidationResult.result) {
							validatedData.Craft = craftValidationResult.result;
						} else {
							return [false, "Crafting validation failed:\n" + craftValidationResult.messages.join("\n")];
						}
					}
					return [true, validatedData];
				},
				importLog(condition, data, character) {
					const group = AssetGroupGet(Player.AssetFamily, condition);
					if (!character || !group)
						return;
					logMessage("curse_change", LogEntryType.plaintext, `${character} imported a curse on ${Player.Name}'s ${getVisibleGroupName(group)}`);
					if (!character.isPlayer()) {
						SendNotificationWithCheck({ msg: `${character.toNicknamedString()} imported a curse on your ${getVisibleGroupName(group)}`, category: ModuleCategory.Curses, sender: character.MemberNumber });
					}
				},
				importRemove(condition, character) {
					if (!curseLift(condition, character)) {
						return "Failed.";
					}
					return true;
				},
			},
		});
	}

	load() {
		if (!moduleIsEnabled(ModuleCategory.Curses)) {
			return;
		}

		hookFunction("ValidationResolveModifyDiff", 0, (args, next) => {
			const params = args[2];
			const result = next(args);

			if (params.C.ID === 0 && result.item) {
				const condition = ConditionsGetCondition("curses", result.item.Asset.Group.Name);
				const curse = condition?.data;
				const character = getChatroomCharacter(params.sourceMemberNumber);
				if (curse &&
					result.item.Asset.Name === curse.Name &&
					!itemColorsEquals(curse.Color, result.item.Color, result.item.Asset, result.item.Asset) &&
					character &&
					checkPermissionAccess("curses_color", character)
				) {
					if (!ItemColorIsDefault(result.item)) {
						curse.Color = cloneDeep(result.item.Color);
					} else {
						delete curse.Color;
					}
					modStorageSync();
				}
			}

			return result;
		}, ModuleCategory.Curses);

		hookFunction("ColorPickerReload", 0, (args, next) => {

			if (!ItemColorCharacter?.IsPlayer() || !ItemColorItem) {
				return next(args);
			}

			const curseCondition = ConditionsGetCondition("curses", ItemColorItem.Asset.Group.Name);
			const curse = curseCondition?.data;
			if (!curse) {
				return next(args);
			}

			// Either propogate the player's color changes to the curse data or disable the color picker
			const options = args[0] ??= {};
			if (checkPermissionAccess("curses_color", getPlayerCharacter())) {
				const originalExit = options.onExit;
				options.onExit = (state, save, ...rest) => {
					originalExit?.(state, save, ...rest);
					if (!save) {
						return;
					}

					// Interpret colors/opacities in their default state as "don't curse them"
					let sync = false;
					if (!CommonArraysEqual(state.colors, state.initialColors)) {
						curse.Color = CommonArraysEqual(state.colors, state.defaultColors) ? undefined : cloneDeep(state.colors);
						sync = true;
					}
					if (!CommonArraysEqual(state.opacity, state.initialOpacity)) {
						(curse.Property ??= {}).Opacity = CommonArraysEqual(state.opacity, state.defaultOpacity) ? undefined : cloneDeep(state.opacity);
						sync = true;
					}
					if (sync) {
						modStorageSync();
					}
				};
			} else if (ConditionsIsConditionInEffect("curses", ItemColorItem.Asset.Group.Name)) {
				options.disabled = true;
				options.heading = [
					ElementCreate({ tag: "q", children: [ItemColorItem.Asset.Description] }),
					" coloring disabled by BCX curse",
				];
			}
			return next(args);
		});

		trackFunction("CharacterAppearanceGenderAllowed");
	}

	run() {
		if (!moduleIsEnabled(ModuleCategory.Curses))
			return;

		this.resetTimer = BCX_setInterval(() => {
			this.triggerCounts.clear();
		}, CURSES_ANTILOOP_RESET_INTERVAL);
	}

	unload() {
		if (this.resetTimer !== null) {
			clearInterval(this.resetTimer);
			this.resetTimer = null;
		}
		if (this.appearanceUpdateTimer !== null) {
			clearTimeout(this.appearanceUpdateTimer);
			this.appearanceUpdateTimer = null;
		}
		removeAllHooksByModule(ModuleCategory.Curses);
	}

	reload() {
		this.unload();
		this.load();
		this.run();
	}

	curseTick(group: AssetGroupName, condition: ConditionsConditionData<"curses">): void {
		const assetGroup = AssetGroupGet(Player.AssetFamily, group);
		if (!assetGroup) {
			console.error(`BCX: AssetGroup not found for curse ${group}`, condition);
			return;
		}

		if (this.suspendedUntil.has(group)) {
			if (Date.now() >= this.suspendedUntil.get(group)!) {
				this.suspendedUntil.delete(group);
				this.triggerCounts.clear();
				ChatRoomActionMessage(`The dormant curse on SourceCharacter's ${getVisibleGroupName(assetGroup)} wakes up again.`, null, [
					{ Tag: "SourceCharacter", MemberNumber: Player.MemberNumber, Text: CharacterNickname(Player) },
				]);
			} else {
				return;
			}
		}

		if (isCursePaused())
			return;

		const curse = condition.data;
		let currentItem = InventoryGet(Player, group);

		// Ignore slave collars
		if (
			(currentItem && CURSE_IGNORED_ITEMS.includes(currentItem.Asset.Name)) ||
			(curse && CURSE_IGNORED_ITEMS.includes(curse.Name))
		) {
			return;
		}

		if (curse === null) {
			if (currentItem && currentItem.Asset.Group.AllowNone) {
				InventoryRemove(Player, group, false);
				this.queueAppearanceUpdate();
				this.pendingMessages.remove.push(currentItem.Asset.Description);
				BCXGlobalEventSystem.emitEvent("curseTrigger", {
					action: "remove",
					group,
				});
			}
			return;
		}

		const asset = AssetGet("Female3DCG", group, curse.Name);
		if (!asset) {
			console.error(`BCX: Asset not found for curse ${group}:${curse.Name}`, curse);
			return;
		}

		// Check we are not bypassing limits
		if (!callOriginal("CharacterAppearanceGenderAllowed", [asset]))
			return;

		let changeType: "" | cursedChange = "";

		if (currentItem && currentItem.Asset.Name !== curse.Name) {
			InventoryRemove(Player, group, false);
			changeType = "swap";
			currentItem = null;
		}

		if (!currentItem) {
			currentItem = AppearanceItem.fromAsset(asset, {
				color: curse.Color,
				property: curse.Property,
				craft: ValidationVerifyCraftData(curse.Craft, asset).result,
				difficulty: curse.Difficulty,
			});

			// re-init extended properties to avoid problems in recent BC versions
			ExtendedItemInit(Player, currentItem, false, false);
			curse.Property = curseCreateCurseItemInfo(currentItem).Property;
			Player.Appearance.push(currentItem);
			if (!changeType) changeType = "add";
		}

		if (curse.curseProperty) {
			const itemProperty = currentItem.Property = (currentItem.Property ?? {});
			const curseProperty = curse.Property ?? {};
			const uniqueProperties = arrayUnique(Object.keys(curseProperty).concat(Object.keys(itemProperty)) as (keyof ItemProperties)[]);
			for (const key of uniqueProperties) {
				if (key === "Effect")
					continue;

				if (CURSE_IGNORED_PROPERTIES.has(key)) {
					delete curseProperty[key];
					continue;
				}

				if (key === "Difficulty" && !curseShouldCurseDifficulty(assetGroup)) {
					delete curseProperty[key];
					continue;
				}

				if (curseProperty[key] === undefined) {
					if (itemProperty[key] !== undefined) {
						delete itemProperty[key];
						if (!changeType) changeType = "update";
					}
				} else if (typeof curseProperty[key] !== typeof itemProperty[key] ||
					!isEqual(curseProperty[key], itemProperty[key])
				) {
					// @ts-expect-error overwrite property with one from curse
					itemProperty[key] = cloneDeep(curseProperty[key]);
					if (!changeType) changeType = "update";
				}
			}
			const itemIgnoredEffects = Array.isArray(itemProperty.Effect) ? itemProperty.Effect.filter(i => CURSE_IGNORED_EFFECTS.includes(i)) : [];
			const itemEffects = Array.isArray(itemProperty.Effect) ? itemProperty.Effect.filter(i => !CURSE_IGNORED_EFFECTS.includes(i)).sort() : [];
			const curseEffects = Array.isArray(curseProperty.Effect) ? curseProperty.Effect.filter(i => !CURSE_IGNORED_EFFECTS.includes(i)).sort() : [];
			if (!CommonArraysEqual(curseEffects, itemEffects)) {
				itemProperty.Effect = curseEffects.concat(itemIgnoredEffects);
			}

			// re-init extended properties to avoid problems in recent BC versions
			ExtendedItemInit(Player, currentItem, false, false);
			curse.Property = curseCreateCurseItemInfo(currentItem).Property;
		} else {
			curse.Property = curseCreateCurseItemInfo(currentItem).Property;
		}

		// Crafted properties are always cursed
		const craftOld = ValidationVerifyCraftData(curse.Craft, asset).result;
		const craftNew = ValidationVerifyCraftData(currentItem.Craft, currentItem.Asset).result;
		if (!isEqual(omitBy(craftOld, isNil), omitBy(craftNew, isNil))) {
			if (craftOld === undefined) {
				delete currentItem.Craft;
			} else {
				currentItem.Craft = {
					...(isObject(currentItem.Craft) ? currentItem.Craft : {}),
					...craftOld,
				};
			}
			if (!changeType) changeType = "update";
		}

		const curseColor = curse.Color ? ServerParseColor(currentItem.Asset, curse.Color, currentItem.Asset.Group.ColorSchema) : [...currentItem.Asset.DefaultColor];
		if (!itemColorsEquals(curseColor, currentItem.Color, currentItem.Asset, currentItem.Asset)) {
			currentItem.Color = cloneDeep(curseColor);
			if (!changeType) changeType = "color";
		}

		if (changeType) {
			this.queueAppearanceUpdate();
			this.pendingMessages[changeType].push(asset.Description);
			BCXGlobalEventSystem.emitEvent("curseTrigger", {
				action: changeType,
				group,
			});

			const counter = (this.triggerCounts.get(group) ?? 0) + 1;
			this.triggerCounts.set(group, counter);

			if (counter >= CURSES_ANTILOOP_THRESHOLD) {
				ChatRoomActionMessage(`Protection triggered: Curses on SourceCharacter's ${getVisibleGroupName(assetGroup)} have been disabled for 10 minutes. Please refrain from triggering curses so rapidly, as it creates strain on the server and may lead to unwanted side effects! If you believe this message was triggered by a bug, please report it to BCX Discord.`, null, [
					{ Tag: "SourceCharacter", MemberNumber: Player.MemberNumber, Text: CharacterNickname(Player) },
				]);
				this.suspendedUntil.set(group, Date.now() + CURSES_ANTILOOP_SUSPEND_TIME);
			}
		}
	}

	/**
	 * Marks the player's appearance as changed by a curse. The refresh and server update are done once for all changes:
	 * at the end of the curse tick, or right after the current action when outside of it (e.g. lifting all curses).
	 */
	private queueAppearanceUpdate(): void {
		this.pendingAppearanceUpdate = true;
		if (this.appearanceUpdateTimer === null) {
			this.appearanceUpdateTimer = BCX_setTimeout(() => {
				this.appearanceUpdateTimer = null;
				this.flushAppearanceUpdate();
			}, 0);
		}
	}

	private flushAppearanceUpdate(): void {
		if (this.appearanceUpdateTimer !== null) {
			clearTimeout(this.appearanceUpdateTimer);
			this.appearanceUpdateTimer = null;
		}
		if (!this.pendingAppearanceUpdate)
			return;
		this.pendingAppearanceUpdate = false;
		CharacterRefresh(Player, true);
		ChatRoomCharacterUpdate(Player);
	}

	private afterCurseTick(): void {
		this.flushAppearanceUpdate();

		for (const changeType of Object.keys(this.pendingMessages) as (cursedChange | "autoremove")[]) {
			const list = this.pendingMessages[changeType];
			if (list.length === 0)
				continue;
			if (list.length >= 3) {
				ChatRoomActionMessage(dictionaryProcess(CURSES_TRIGGER_TEXTS_BATCH[changeType], { PLAYER_NAME: "SourceCharacter" }), null, [
					{ Tag: "SourceCharacter", MemberNumber: Player.MemberNumber, Text: CharacterNickname(Player) },
				]);
				if (changeType !== "autoremove") {
					logMessage("curse_trigger", LogEntryType.curseTriggerBatch, changeType);
				}
			} else {
				for (const item of list) {
					ChatRoomActionMessage(dictionaryProcess(CURSES_TRIGGER_TEXTS[changeType], { PLAYER_NAME: "SourceCharacter", ASSET_NAME: item }), null, [
						{ Tag: "SourceCharacter", MemberNumber: Player.MemberNumber, Text: CharacterNickname(Player) },
					]);
					if (changeType !== "autoremove") {
						logMessage("curse_trigger", LogEntryType.curseTrigger, [changeType, item]);
					}
				}
			}
			this.pendingMessages[changeType] = [];
		}
	}

	private curseStateChange(curse: AssetGroupName, data: ConditionsConditionData<"curses">, newState: boolean): void {
		const group = AssetGroupGet(Player.AssetFamily, curse);
		if (!newState &&
			data.data &&
			(data.requirements ? data.data.itemRemove : ConditionsGetCategoryData("curses").data?.itemRemove) &&
			group?.AllowNone
		) {
			// Removal of cursed item when curse becomes inactive
			const currentItem = InventoryGet(Player, curse);
			// Only remove if it is the cursed item and it is not locked
			if (currentItem &&
				currentItem.Asset.Name === data.data.Name &&
				InventoryGetLock(currentItem) == null
			) {
				InventoryRemove(Player, curse, false);
				this.queueAppearanceUpdate();
				this.pendingMessages.autoremove.push(currentItem.Asset.Description);
				BCXGlobalEventSystem.emitEvent("curseTrigger", {
					action: "autoremove",
					group: curse,
				});
			}
		}
	}
}
