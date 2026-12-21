using Content.Goobstation.Common.Construction;
using Content.Goobstation.Shared.StrangeMood;
using Content.Shared.Construction;
using Content.Shared.Construction.NodeEntities;
using Content.Shared.Construction.Prototypes;
using Content.Shared.Inventory;
using Content.Shared.Popups;
using Content.Shared.Random.Helpers;
using Content.Shared.StatusEffectNew;
using Robust.Shared.GameObjects;
using Robust.Shared.Prototypes;
using Robust.Shared.Random;

namespace Content.Goobstation.Server.StrangeMood;

/// <summary>
/// Strange mood system (Dwarf Fortress style), server-side only.
/// <see cref="StrangeMoodComponent"/> is not networked, so this system never runs clientside.
/// Every <see cref="StrangeMoodComponent.UpdateRate"/> a mob rolls <see cref="StrangeMoodComponent.Probability"/>
/// (plus <see cref="StrangeMoodComponent.HallucinationMultiplier"/> if it has the hallucination status effect)
/// to start a strange mood. The mood picks a construction recipe from the weighted list,
/// announces it to the mob, and ends when the mob crafts exactly that item. There is no timeout.
/// </summary>
public sealed partial class StrangeMoodSystem : EntitySystem
{
    [Dependency] private readonly InventorySystem _inventory = default!;
    [Dependency] private readonly StatusEffectsSystem _statusEffects = default!;
    [Dependency] private readonly SharedPopupSystem _popup = default!;
    [Dependency] private readonly IPrototypeManager _proto = default!;
    [Dependency] private readonly IRobustRandom _random = default!;

    public override void Initialize()
    {
        base.Initialize();

        SubscribeLocalEvent<StrangeMoodComponent, ComponentInit>(OnComponentInit);
        SubscribeLocalEvent<StrangeMoodComponent, ConstructedEvent>(OnConstructed);
    }

    private void OnComponentInit(Entity<StrangeMoodComponent> ent, ref ComponentInit args)
    {
        if (ent.Comp.SpawnWith is { } spawnWith)
            _inventory.SpawnItemOnEntity(ent, spawnWith);
    }

    public override void Update(float frameTime)
    {
        base.Update(frameTime);

        var query = EntityQueryEnumerator<StrangeMoodComponent>();
        while (query.MoveNext(out var uid, out var comp))
        {
            // A cure status effect (applied by the cure reagent, e.g. haloperidol) stops an
            // active mood and prevents a new one while it is active.
            if (comp.CureEffectId is { } cureEffect && _statusEffects.HasStatusEffect(uid, cureEffect))
            {
                if (comp.IsActive)
                    StopMood(uid, comp);
                continue;
            }

            // A mood lasts until the desired item is made - no timeout.
            if (comp.IsActive)
                continue;

            comp.NextUpdate -= TimeSpan.FromSeconds(frameTime);
            if (comp.NextUpdate > TimeSpan.Zero)
                continue;

            comp.NextUpdate = comp.UpdateRate;

            var chance = comp.Probability;
            if (_statusEffects.HasStatusEffect(uid, comp.HallucinationID))
                chance += comp.HallucinationMultiplier;

            if (_random.Prob(chance))
                StartMood(uid, comp);
        }
    }

    /// <summary>
    /// Stops an active strange mood (the dwarf is under the cure status effect).
    /// </summary>
    private void StopMood(EntityUid uid, StrangeMoodComponent comp)
    {
        comp.IsActive = false;
        comp.ActiveToMake = null;

        _popup.PopupEntity(Loc.GetString("strange-mood-cured"), uid, uid);
        Log.Info($"Strange mood of {ToPrettyString(uid)} stopped by cure.");
    }

    /// <summary>
    /// Starts a strange mood: picks a random construction recipe from the weighted list
    /// and privately announces it to the mob.
    /// </summary>
    private void StartMood(EntityUid uid, StrangeMoodComponent comp)
    {
        var variants = _proto.Index(comp.VariantsToMake);
        var picked = variants.Pick(_random);

        if (!ResolveGoal(picked, out var resultProto, out var resultName))
        {
            Log.Warning($"Strange mood of {ToPrettyString(uid)} picked invalid construction recipe '{picked}'; mood not started.");
            return;
        }

        comp.IsActive = true;
        comp.ActiveToMake = picked;

        _popup.PopupEntity(Loc.GetString("strange-mood-start", ("item", resultName)), uid, uid);
        Log.Info($"Strange mood started for {ToPrettyString(uid)}: wants to make {resultProto} ({picked}).");
    }

    /// <summary>
    /// Handles the <see cref="ConstructedEvent"/>: ends the mood if the mob made
    /// exactly the item it wanted.
    /// </summary>
    private void OnConstructed(Entity<StrangeMoodComponent> ent, ref ConstructedEvent args)
    {
        var comp = ent.Comp;

        if (!comp.IsActive || comp.ActiveToMake is null)
            return;

        var toMake = comp.ActiveToMake.Value;
        if (!ResolveGoal(toMake, out var resultProto, out var resultName))
            return;

        var constructedProto = MetaData(args.Entity).EntityPrototype?.ID;
        if (constructedProto != resultProto)
            return;

        comp.IsActive = false;
        comp.ActiveToMake = null;

        // The crafted item gets strange mood bonuses
        // (increased melee damage, faster do-afters).
        EnsureComp<StrangeMoodItemBonusComponent>(args.Entity);

        _popup.PopupEntity(Loc.GetString("strange-mood-end", ("item", resultName)), ent, ent);
        Log.Info($"Strange mood of {ToPrettyString(ent)} satisfied by making {resultProto} ({resultName}).");
    }

    /// <summary>
    /// Resolves what entity a construction recipe produces:
    /// the entity of the recipe's target graph node.
    /// </summary>
    private bool ResolveGoal(ProtoId<ConstructionPrototype> constructionId, out string? resultProto, out string resultName)
    {
        resultProto = null;
        resultName = constructionId.Id;

        if (!_proto.TryIndex(constructionId, out ConstructionPrototype? recipe) ||
            !_proto.TryIndex(recipe.Graph, out ConstructionGraphPrototype? graph) ||
            !graph.Nodes.TryGetValue(recipe.TargetNode, out var node) ||
            node.Entity is not StaticNodeEntity staticNode ||
            staticNode.Id is null)
            return false;

        resultProto = staticNode.Id;
        if (_proto.TryIndex(staticNode.Id, out EntityPrototype? resultEntity))
            resultName = resultEntity.Name;

        return true;
    }
}