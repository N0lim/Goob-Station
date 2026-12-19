using Content.Shared.Chemistry.Reagent;
using Content.Shared.Construction.Prototypes;
using Content.Shared.Random;
using Robust.Shared.Prototypes;

namespace Content.Goobstation.Shared.StrangeMood;

/// <summary>
/// Strange mood, Dwarf Fortress style.
/// A mob periodically rolls a chance to enter a strange mood: while the mood is active
/// it must craft a specific item picked from <see cref="VariantsToMake"/>.
/// The mood ends when the mob crafts exactly that item; there is no timeout.
/// The component is not networked, so the system handling it is server-side only.
/// </summary>
[RegisterComponent/*, NetworkedComponent*/]
public sealed partial class StrangeMoodComponent : Component
{
    /// <summary>
    /// Is strange mood active now
    /// </summary>
    [DataField]
    public bool IsActive = false;

    /// <summary>
    /// Probability to start strange mood every update
    /// </summary>
    [DataField]
    public float Probability = 0.0005555555f; // 1/1800, average in 30 minutes

    /// <summary>
    /// hallucination * multiplier + probability = actual probability for making strange mood active
    /// </summary>
    [DataField]
    public float HallucinationMultiplier = 0;

    /// <summary>
    /// What status effect prototype we consider as hallucinations
    /// </summary>
    [DataField]
    public EntProtoId HallucinationID = "StatusEffectSeeingRainbow";

    /// <summary>
    /// How often we want to update
    /// </summary>
    [DataField]
    public TimeSpan UpdateRate = TimeSpan.FromSeconds(1);

    /// <summary>
    /// When we want to update next time
    /// </summary>
    [DataField]
    public TimeSpan NextUpdate = TimeSpan.Zero;

    /// <summary>
    /// What we want to spawn when component added or when entity spawned with it,
    /// usually it would be some drug to stop strange mood
    /// </summary>
    [DataField]
    public EntProtoId? SpawnWith = null;

    /// <summary>
    /// Reagent that stops and prevents the strange mood once it is present
    /// in the mob's bloodstream in enough quantity (see <see cref="CureThreshold"/>).
    /// Haloperidol is the canonical cure.
    /// </summary>
    [DataField]
    public ProtoId<ReagentPrototype>? CureReagentId = null;

    /// <summary>
    /// How many units of <see cref="CureReagentId"/> must be in the bloodstream
    /// for the strange mood to be stopped / prevented.
    /// </summary>
    [DataField]
    public float CureThreshold = 15f;

    /// <summary>
    /// List of possible goals to make items when strange mood started
    /// </summary>
    [DataField(required: true)]
    public ProtoId<WeightedRandomConstructionPrototype> VariantsToMake;

    /// <summary>
    /// What recepie we want to make when strange mood is active
    /// </summary>
    [DataField]
    public ProtoId<ConstructionPrototype>? ActiveToMake;
}
