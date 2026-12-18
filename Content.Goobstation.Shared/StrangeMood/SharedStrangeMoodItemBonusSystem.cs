using Content.Shared._Shitmed.DoAfter;
using Content.Shared.Weapons.Melee.Events;

namespace Content.Goobstation.Shared.StrangeMood;

/// <summary>
/// Goobstation - applies the strange mood item bonuses:
/// increased melee damage and faster do-afters when using the item.
/// Both handlers are inert for items that don't use them, so the component
/// can be attached to any crafted item.
/// </summary>
public sealed class SharedStrangeMoodItemBonusSystem : EntitySystem
{
    public override void Initialize()
    {
        base.Initialize();

        SubscribeLocalEvent<StrangeMoodItemBonusComponent, MeleeHitEvent>(OnMeleeHit);
        SubscribeLocalEvent<StrangeMoodItemBonusComponent, GetDoAfterDelayMultiplierEvent>(OnGetDoAfterDelayMultiplier);
    }

    /// <summary>
    /// Boosts the bonus damage of the hit by the melee multiplier.
    /// Added to <see cref="MeleeHitEvent.BonusDamage"/> so it composes with
    /// other melee bonuses (e.g. weapon random damage).
    /// </summary>
    private void OnMeleeHit(Entity<StrangeMoodItemBonusComponent> ent, ref MeleeHitEvent args)
    {
        if (!args.IsHit || ent.Comp.MeleeDamageMultiplier <= 1f)
            return;

        args.BonusDamage += args.BaseDamage * (ent.Comp.MeleeDamageMultiplier - 1f);
    }

    /// <summary>
    /// Shortens do-afters started while using this item. Raised on the used item
    /// by <see cref="Content.Shared.DoAfter.SharedDoAfterSystem"/>; composes
    /// multiplicatively with other delay modifiers.
    /// </summary>
    private void OnGetDoAfterDelayMultiplier(Entity<StrangeMoodItemBonusComponent> ent, ref GetDoAfterDelayMultiplierEvent args)
    {
        if (ent.Comp.DoAfterDelayMultiplier <= 0f)
            return;

        args.Multiplier *= ent.Comp.DoAfterDelayMultiplier;
    }
}