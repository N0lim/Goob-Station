namespace Content.Goobstation.Shared.StrangeMood;

/// <summary>
/// Goobstation - bonus applied to items crafted during a strange mood.
/// Attached by the strange mood system when the mob finishes its goal item.
/// The bonuses are inert for items that don't use them: the melee multiplier
/// only affects items that deal melee damage, and the do-after multiplier
/// only affects do-afters started while using this item. Both effects are
/// server-authoritative, so the component is intentionally not networked.
/// </summary>
[RegisterComponent]
public sealed partial class StrangeMoodItemBonusComponent : Component
{
    /// <summary>
    /// Multiplier for the melee damage this item deals on hit. 1 = no bonus.
    /// </summary>
    [DataField]
    public float MeleeDamageMultiplier = 1.25f;

    /// <summary>
    /// Multiplier for the delay of do-afters started using this item.
    /// 1 = no change, below 1 = faster.
    /// </summary>
    [DataField]
    public float DoAfterDelayMultiplier = 0.8f;
}